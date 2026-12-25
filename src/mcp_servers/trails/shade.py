"""How much of a track lies in the shade of trees in summer.

Uses Meta's and WRI's global canopy height map (1 m resolution, CC BY 4.0) and
the position of the sun at midday in July. The time of day hardly matters: three
hours earlier or later gave at most a few percent more shade on the trails this
was tried on. Only the parts of the map around the track are read
from its public bucket. Not considered: buildings, the terrain, and trees that
were planted or felled since the imagery was taken (mostly 2018-2020).
"""

from __future__ import annotations

import math

import numpy as np
import rasterio
from rasterio.errors import RasterioError
from rasterio.windows import from_bounds

VERSION = 1  # increase to have all tracks analysed again

_TILE_URL = "https://dataforgood-fb-data.s3.amazonaws.com/forests/v1/alsgedi_global_v6_float/chm/{}.tif"
_TILE_ZOOM = 9
_EARTH_RADIUS = 6_378_137

STEP_M = 20  # length of the pieces that the track is analysed in
_CHUNK_POINTS = 60  # points per map window
_MAX_POINTS = 10_000  # 200 km
_MIN_TREE_M = 3
_HEAD_M = 1.5
_REACH_M = 40  # how far away a tree can still cast its shadow on the path

# Tracks and map are off by some metres, so each point is the average of a few.
_SPREAD = [(0, 0)] + [(4 * math.cos(a), 4 * math.sin(a)) for a in np.arange(0, 2 * math.pi, math.pi / 4)]

_SUN_DECLINATION = 20.4  # degrees, on 21 July


class ShadeError(Exception):
    """The analysis failed; the message is shown to the user."""


def analyse_shade(segments: list[list[list[float | None]]]) -> list[list[int]]:
    """Return the shade in percent of every STEP_M metres, per segment."""
    lines = [_resample(segment) for segment in segments]
    points = [point for line in lines for point in line]
    if not points:
        raise ShadeError("The track is too short")
    if len(points) > _MAX_POINTS:
        raise ShadeError("The track is too long")

    shade: list[float] = []
    try:
        with rasterio.Env(
            GDAL_DISABLE_READDIR_ON_OPEN="EMPTY_DIR", GDAL_HTTP_TIMEOUT=30, GDAL_HTTP_MAX_RETRY=3, GDAL_CACHEMAX=64
        ):
            for i in range(0, len(points), _CHUNK_POINTS):
                shade += _shade_of(points[i : i + _CHUNK_POINTS])
    except RasterioError as exc:
        raise ShadeError("The tree height map could not be read") from exc

    values = iter(shade)
    return [[round(100 * next(values)) for _ in line] for line in lines]


def _resample(segment: list[list[float | None]]) -> list[tuple[float, float]]:
    """Points at equal distances along a segment, so that each counts the same."""
    points: list[tuple[float, float]] = []
    until_next = STEP_M / 2
    for a, b in zip(segment, segment[1:]):
        metres = math.hypot(b[0] - a[0], (b[1] - a[1]) * math.cos(math.radians(a[0]))) * 111_195
        position = until_next
        while position < metres:
            f = position / metres
            points.append((a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f))
            position += STEP_M
        until_next = position - metres
    return points


def _shade_of(points: list[tuple[float, float]]) -> list[float]:
    """Share of shade (0-1) around each point."""
    lat = sum(p[0] for p in points) / len(points)
    # The map is in Web Mercator, where a metre is stretched by this factor
    stretch = 1 / math.cos(math.radians(lat))
    centre = np.array([_mercator(*p) for p in points])
    xy = centre[:, None, :] + np.array(_SPREAD)[None, :, :] * stretch  # point, spread, x/y

    heights = _Heights(points, centre, margin=(_REACH_M + 10) * stretch)
    shaded = heights.at(xy) >= _MIN_TREE_M
    # At solar noon the sun is due south, or north of the point in the tropics
    sun_slope = math.tan(math.radians(max(90 - abs(lat - _SUN_DECLINATION), 1)))
    towards_sun = np.array([0, -stretch if lat > _SUN_DECLINATION else stretch])
    for distance in np.arange(1.5, _REACH_M, 1.5):
        needed = max(_HEAD_M + distance * sun_slope, _MIN_TREE_M)
        shaded |= heights.at(xy + towards_sun * distance) >= needed
    return shaded.mean(axis=1).tolist()


def _mercator(lat: float, lon: float) -> tuple[float, float]:
    return (
        _EARTH_RADIUS * math.radians(lon),
        _EARTH_RADIUS * math.log(math.tan(math.pi / 4 + math.radians(lat) / 2)),
    )


def _tile(lat: float, lon: float) -> str:
    """Quadkey of the map tile that holds a point."""
    n = 2**_TILE_ZOOM
    x = int((lon + 180) / 360 * n)
    y = int((1 - math.asinh(math.tan(math.radians(lat))) / math.pi) / 2 * n)
    return "".join(str((x >> i & 1) + 2 * (y >> i & 1)) for i in reversed(range(_TILE_ZOOM)))


class _Heights:
    """Tree heights around some points."""

    def __init__(self, points: list[tuple[float, float]], centre: np.ndarray, margin: float):
        x_min, y_min = centre.min(axis=0) - margin
        x_max, y_max = centre.max(axis=0) + margin
        self._windows = []
        for tile in {_tile(*p) for p in points}:
            with rasterio.open(_TILE_URL.format(tile)) as source:
                window = from_bounds(x_min, y_min, x_max, y_max, source.transform).round_offsets().round_lengths()
                # Outside of the tile this is 0; the neighbour tile fills it in
                data = source.read(1, window=window, boundless=True, fill_value=0)
                self._windows.append((np.where(data == 255, 0, data), ~source.window_transform(window)))

    def at(self, xy: np.ndarray) -> np.ndarray:
        result = np.zeros(xy.shape[:-1])
        for data, to_pixel in self._windows:
            columns = np.floor(to_pixel.a * xy[..., 0] + to_pixel.c).astype(int)
            rows = np.floor(to_pixel.e * xy[..., 1] + to_pixel.f).astype(int)
            inside = (rows >= 0) & (rows < data.shape[0]) & (columns >= 0) & (columns < data.shape[1])
            result[inside] = np.maximum(result[inside], data[rows[inside], columns[inside]])
        return result

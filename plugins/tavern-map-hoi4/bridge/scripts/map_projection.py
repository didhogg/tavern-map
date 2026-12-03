"""The coordinate transform shared by map export and position lookup."""

import math

import numpy as np


class Field:
    def __init__(self, values, spacing, width):
        self.v, self.spacing, self.width = values, spacing, width

    def __call__(self, xf, yf):
        u = (np.asarray(xf, float) % self.width) / self.spacing
        v = np.asarray(yf, float) / self.spacing
        values = self.v
        i0 = np.clip(np.floor(v).astype(int), 0, values.shape[0] - 2)
        a = np.clip(v - i0, 0, 1)
        j0 = np.floor(u).astype(int) % values.shape[1]
        j1 = (j0 + 1) % values.shape[1]
        span = self.width - (values.shape[1] - 1) * self.spacing
        b = u - np.floor(u)
        b = np.where(j1 == 0, b * self.spacing / span, b)
        return (values[i0, j0] * ((1 - a) * (1 - b))[..., None] + values[i0, j1] * ((1 - a) * b)[..., None]
                + values[i0 + 1, j0] * (a * (1 - b))[..., None] + values[i0 + 1, j1] * (a * b)[..., None])


class Projection:
    def __init__(self, width, height):
        self.W, self.H = width, height
        self.R = width / (2 * math.pi)
        self.x0, self.yeq, self.s = 0.0, height / 2, 1.0
        self.fields = []

    @classmethod
    def from_index(cls, index, settings):
        result = cls(index['width'], index['height'])
        result.x0, result.yeq, result.s = (settings['params'][key] for key in ('x0', 'yeq', 's'))
        for field in settings['fields']:
            spacing = field['spacing']
            columns = math.ceil(result.W / spacing)
            result.fields.append(Field(np.array(field['values'])[:, :columns], spacing, result.W))
        return result

    def inv_lat(self, y, yeq=None, s=None):
        yeq = self.yeq if yeq is None else yeq
        s = self.s if s is None else s
        return np.degrees(2.5 * np.arctan(np.exp(0.8 * (yeq - y) / (s * self.R))) - 0.625 * np.pi)

    def inv_lon(self, x):
        return ((x - self.x0) * 360.0 / self.W + 180.0) % 360.0 - 180.0

    def real_position(self, xf, yf):
        xf = np.asarray(xf, float).copy()
        yf = np.asarray(yf, float).copy()
        for field in self.fields:
            displacement = field(xf, yf)
            xf += displacement[..., 0]
            yf += displacement[..., 1]
        return xf, yf

    def to_lonlat(self, xf, yf):
        x, y = self.real_position(xf, yf)
        return self.inv_lon(x), self.inv_lat(y)

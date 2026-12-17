// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

//! The hero emblem: the NVIDIA eye logo rendered on a 3D perspective-tilted
//! plane onto 2×4 Braille sub-pixels with depth shading, traveling specular
//! sheen, and a discovery scan gleam.

use ratatui::{
    buffer::Buffer,
    layout::Rect,
    style::{Color, Style},
};

/// The brightest emblem colour, which answers flash toward.
pub(super) const LIME: (u8, u8, u8) = (212, 255, 94);
const DEEP: (u8, u8, u8) = (22, 64, 20);
const GREEN: (u8, u8, u8) = (118, 185, 0);

/// 48×32 silhouette of the official NVIDIA eye asset (`nvidia-eye.png.base64`).
const EYE_W: usize = 48;
const EYE_H: usize = 32;
const EYE_MASK: [u64; EYE_H] = [
    0x00003fffffff,
    0x00003fffffff,
    0x00003fffffff,
    0x00003fffffff,
    0x0000c3ffffff,
    0x000fc03fffff,
    0x003fc00fffff,
    0x00fc3f03ffff,
    0x03e03fc0ffff,
    0x07c02ff07fff,
    0x1f03c0f83fff,
    0x3e0fc07c1fff,
    0x7c3e301e0fff,
    0xf87c381f0fff,
    0xf8783c3e0fff,
    0x7c783e7c1fff,
    0x3c383ff83fff,
    0x3e3c3ff0fcff,
    0x1e1e3fe1f87f,
    0x1f0f3f83f01f,
    0x0f87be0fc00f,
    0x07c3c01f801f,
    0x03e0c0fe007f,
    0x01f03ffc01ff,
    0x00fc3fe007ff,
    0x003fbe003fff,
    0x000fc001ffff,
    0x0003c03fffff,
    0x00003fffffff,
    0x00003fffffff,
    0x00003fffffff,
    0x00003fffffff,
];

type Vector = [f32; 3];

/// What the emblem draws this frame.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) struct Pose {
    /// Seconds since the emblem appeared, for the slow breathing sway.
    pub time: f32,
    /// Accumulated phase (boosted briefly when an answer is confirmed).
    pub angle: f32,
    /// 0 at rest, 1 at the peak of an answer's flash.
    pub flash: f32,
    /// Whether the target is being read: a luminous scan beam sweeps the eye.
    pub scanning: bool,
}

/// Linear interpolation between two RGB triples.
pub(super) fn mix(from: (u8, u8, u8), to: (u8, u8, u8), amount: f32) -> (u8, u8, u8) {
    let amount = amount.clamp(0.0, 1.0);
    let channel = |a: u8, b: u8| (f32::from(a) + (f32::from(b) - f32::from(a)) * amount) as u8;
    (
        channel(from.0, to.0),
        channel(from.1, to.1),
        channel(from.2, to.2),
    )
}

pub(super) fn rgb((r, g, b): (u8, u8, u8)) -> Color {
    Color::Rgb(r, g, b)
}

/// Deep emerald at 0, NVIDIA green in the middle, electric lime at 1.
pub(super) fn ramp(intensity: f32) -> (u8, u8, u8) {
    let intensity = intensity.clamp(0.0, 1.0);
    if intensity < 0.55 {
        mix(DEEP, GREEN, intensity / 0.55)
    } else {
        mix(GREEN, LIME, (intensity - 0.55) / 0.45)
    }
}

fn dot(a: Vector, b: Vector) -> f32 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}

fn rotate(vector: Vector, x: f32, y: f32, z: f32) -> Vector {
    let [mut a, mut b, mut c] = vector;
    let (sin, cos) = x.sin_cos();
    (b, c) = (b * cos - c * sin, b * sin + c * cos);
    let (sin, cos) = y.sin_cos();
    (a, c) = (a * cos + c * sin, -a * sin + c * cos);
    let (sin, cos) = z.sin_cos();
    (a, b) = (a * cos - b * sin, a * sin + b * cos);
    [a, b, c]
}

fn sample_eye(u: f32, v: f32) -> bool {
    let nx = (u + 1.0) * 0.5;
    let ny = (1.0 - v) * 0.5;
    if !(0.0..1.0).contains(&nx) || !(0.0..1.0).contains(&ny) {
        return false;
    }
    let col = ((nx * EYE_W as f32) as usize).min(EYE_W - 1);
    let row = ((ny * EYE_H as f32) as usize).min(EYE_H - 1);
    (EYE_MASK[row] & (1u64 << (EYE_W - 1 - col))) != 0
}

/// Braille sub-pixels with the brightness of the brightest dot drawn on each.
pub(super) struct Canvas {
    width: usize,
    height: usize,
    dots: Vec<f32>,
}

impl Canvas {
    pub(super) fn new(columns: u16, rows: u16) -> Self {
        let width = usize::from(columns) * 2;
        let height = usize::from(rows) * 4;
        Self {
            width,
            height,
            dots: vec![-1.0; width * height],
        }
    }

    fn plot(&mut self, x: usize, y: usize, intensity: f32) {
        if x < self.width && y < self.height {
            let dot = &mut self.dots[y * self.width + x];
            *dot = dot.max(intensity);
        }
    }

    /// The Braille character and brightness of each cell, row by row.
    pub(super) fn cells(&self) -> Vec<Vec<Option<(char, f32)>>> {
        const BITS: [[u32; 4]; 2] = [[0x01, 0x02, 0x04, 0x40], [0x08, 0x10, 0x20, 0x80]];
        (0..self.height / 4)
            .map(|row| {
                (0..self.width / 2)
                    .map(|column| {
                        let mut bits = 0;
                        let mut brightest = -1.0_f32;
                        for (dx, column_bits) in BITS.iter().enumerate() {
                            for (dy, bit) in column_bits.iter().enumerate() {
                                let dot = self.dots[(row * 4 + dy) * self.width + column * 2 + dx];
                                if dot >= 0.0 {
                                    bits |= bit;
                                    brightest = brightest.max(dot);
                                }
                            }
                        }
                        (bits != 0)
                            .then(|| (char::from_u32(0x2800 + bits).unwrap_or(' '), brightest))
                    })
                    .collect()
            })
            .collect()
    }

    /// Draw the lit cells into `area` of `buffer`, leaving the rest as it was
    /// so the terminal's own background shows through.
    pub(super) fn draw(&self, buffer: &mut Buffer, area: Rect, flash: f32) {
        for (row, cells) in self.cells().into_iter().enumerate() {
            for (column, cell) in cells.into_iter().enumerate() {
                let (Ok(dx), Ok(dy)) = (u16::try_from(column), u16::try_from(row)) else {
                    continue;
                };
                if dx >= area.width || dy >= area.height {
                    continue;
                }
                let Some((symbol, brightness)) = cell else {
                    continue;
                };
                let lit = brightness + flash * (1.0 - brightness) * 0.8;
                let color = mix(ramp(lit), LIME, flash * 0.45);
                if let Some(target) = buffer.cell_mut((area.x + dx, area.y + dy)) {
                    target
                        .set_char(symbol)
                        .set_style(Style::new().fg(rgb(color)));
                }
            }
        }
    }
}

/// Rasterize the 3D-tilted, shaded NVIDIA eye for `pose` onto `columns` × `rows` cells.
pub(super) fn emblem(columns: u16, rows: u16, pose: Pose) -> Canvas {
    let mut canvas = Canvas::new(columns, rows);
    if columns == 0 || rows == 0 {
        return canvas;
    }
    let (width, height) = (canvas.width, canvas.height);
    // Gentle, hypnotic 3D perspective sway — tilts slightly further on answer kicks.
    let yaw = (pose.angle * 0.65).sin() * 0.36;
    let pitch = (pose.time * 0.55).cos() * 0.14;
    let roll = (pose.time * 0.35).sin() * 0.04;

    let right = rotate([1.0, 0.0, 0.0], pitch, yaw, roll);
    let up = rotate([0.0, 1.0, 0.0], pitch, yaw, roll);
    let normal = rotate([0.0, 0.0, 1.0], pitch, yaw, roll);

    const CAMERA_Z: f32 = 3.6;
    const FOCAL: f32 = 2.6;
    let camera: Vector = [0.0, 0.0, CAMERA_Z];
    let cam_dot_n = dot(camera, normal);

    // Match the eye's 48:32 (1.5:1) proportions inside the canvas.
    let aspect = width as f32 / height as f32;
    let half_w = 1.05_f32;
    let half_h = half_w / 1.5;

    // Slow specular glint drifting across the 3D surface.
    let sheen_pos = ((pose.time * 0.75).rem_euclid(3.6) - 1.3) * 1.4;
    let scan_pos = (pose.time * 2.2).sin() * 1.05;

    for py in 0..height {
        let sy = (1.0 - 2.0 * (py as f32 + 0.5) / height as f32) * 0.86;
        for px in 0..width {
            let sx = (2.0 * (px as f32 + 0.5) / width as f32 - 1.0) * 0.86 * (aspect / 1.5);
            let dir: Vector = [sx, sy, -FOCAL];
            let denom = dot(dir, normal);
            if denom.abs() < 1e-4 {
                continue;
            }
            let t = -cam_dot_n / denom;
            if t <= 0.0 {
                continue;
            }
            let hit: Vector = [
                camera[0] + t * dir[0],
                camera[1] + t * dir[1],
                camera[2] + t * dir[2],
            ];
            let u = dot(hit, right) / half_w;
            let v = dot(hit, up) / half_h;
            if !sample_eye(u, v) {
                continue;
            }
            // Perspective depth shading: closer side catches bright lime, far side recedes.
            let depth = ((hit[2] + 0.55) / 1.1).clamp(0.0, 1.0);
            // Soft directional specular highlight sweeping across the tilted plane.
            let d_sheen = (u + v * 0.45 - sheen_pos) / 0.34;
            let sheen = (-d_sheen * d_sheen).exp() * 0.55;
            // Subtle warm inner glow around the eye's spiral center.
            let center_dist = ((u + 0.14).powi(2) + (v - 0.04).powi(2)).sqrt();
            let core_glow = (1.0 - center_dist * 0.9).clamp(0.0, 1.0) * 0.22;
            // Discovery scan beam.
            let scan = if pose.scanning {
                let d_scan = (u - scan_pos) / 0.16;
                (-d_scan * d_scan).exp() * 0.65
            } else {
                0.0
            };
            let intensity = (0.28 + depth * 0.42 + core_glow + sheen + scan).clamp(0.0, 1.0);
            canvas.plot(px, py, intensity);
        }
    }
    canvas
}

#[cfg(test)]
mod tests {
    use super::{Pose, emblem};

    fn lit(columns: u16, rows: u16, pose: Pose) -> usize {
        emblem(columns, rows, pose)
            .cells()
            .iter()
            .flatten()
            .filter(|cell| cell.is_some())
            .count()
    }

    #[test]
    fn the_emblem_draws_braille_inside_its_canvas_and_turns_over_time() {
        let pose = |angle| Pose {
            time: angle,
            angle,
            flash: 0.0,
            scanning: false,
        };
        let first = emblem(20, 8, pose(0.0)).cells();
        let later = emblem(20, 8, pose(1.2)).cells();
        assert_eq!(first.len(), 8);
        assert!(first.iter().all(|row| row.len() == 20));
        assert!(
            first
                .iter()
                .flatten()
                .flatten()
                .all(|(symbol, _)| ('\u{2801}'..='\u{28ff}').contains(symbol))
        );
        assert!(lit(20, 8, pose(0.0)) > 40, "the emblem is barely visible");
        assert_ne!(first, later, "the emblem does not tilt in 3D");
    }

    #[test]
    fn scanning_sweeps_a_beam_across_the_emblem() {
        let pose = Pose {
            time: 1.0,
            angle: 1.0,
            flash: 0.0,
            scanning: true,
        };
        let scanning = emblem(20, 8, pose).cells();
        let calm = emblem(
            20,
            8,
            Pose {
                scanning: false,
                ..pose
            },
        )
        .cells();
        assert_ne!(scanning, calm);
        assert_eq!(lit(0, 0, pose), 0);
    }
}

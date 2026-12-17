// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

//! The hero emblem: the official NVIDIA eye logo rendered onto 2×4 Braille
//! sub-pixels. On launch it materializes from scattered dots while sweeping in
//! from the left on a 3D plane, then locks dead-flat with an occasional
//! diagonal specular sheen synced to the NEMOCLAW wordmark.

use ratatui::{
    buffer::Buffer,
    layout::Rect,
    style::{Color, Style},
};

/// The brightest emblem colour, which answers flash toward.
pub(super) const LIME: (u8, u8, u8) = (212, 255, 94);
const DEEP: (u8, u8, u8) = (40, 108, 20);
const GREEN: (u8, u8, u8) = (118, 185, 0);
const SPECULAR: (u8, u8, u8) = (240, 255, 195);

/// 56×36 silhouette of the official NVIDIA eye asset (`nvidia-eye.png.base64`).
const EYE_W: usize = 56;
const EYE_H: usize = 36;
const EYE_MASK: [u64; EYE_H] = [
    0x000007ffffffff,
    0x000007ffffffff,
    0x000007ffffffff,
    0x000007ffffffff,
    0x000007ffffffff,
    0x0000780fffffff,
    0x0003f801ffffff,
    0x001fff003fffff,
    0x007f07f01fffff,
    0x01f807fc07ffff,
    0x03e007ff03ffff,
    0x0fc0781f81ffff,
    0x1f81f807e07fff,
    0x3f07f803f03fff,
    0xfe1f8700f81fff,
    0xfc3e0781f83fff,
    0x7c3e07c3f07fff,
    0x7e1e07c7e0ffff,
    0x3e1e07efc1ffff,
    0x3f0f07ff83fbff,
    0x1f0f87ff07f0ff,
    0x0f87c7fc1fc03f,
    0x0fc3e7f83f801f,
    0x07e1ffc0ff001f,
    0x03f07803fc007f,
    0x01f8180ff001ff,
    0x00fc07ffc007ff,
    0x003f07ff001fff,
    0x001fe7f000ffff,
    0x0007f80007ffff,
    0x0001f8007fffff,
    0x0000181fffffff,
    0x000007ffffffff,
    0x000007ffffffff,
    0x000007ffffffff,
    0x000007ffffffff,
];

type Vector = [f32; 3];

/// What the emblem draws this frame.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) struct Pose {
    /// Seconds since the emblem appeared, driving the entrance sweep and sheen.
    pub time: f32,
    /// Accumulated phase (kept for motion compatibility).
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

/// Deep NVIDIA emerald (0.0) -> NVIDIA green (0.52) -> electric lime (0.86) -> specular gleam (1.0).
pub(super) fn ramp(intensity: f32) -> (u8, u8, u8) {
    let intensity = intensity.clamp(0.0, 1.0);
    if intensity < 0.52 {
        mix(DEEP, GREEN, intensity / 0.52)
    } else if intensity < 0.86 {
        mix(GREEN, LIME, (intensity - 0.52) / 0.34)
    } else {
        mix(LIME, SPECULAR, (intensity - 0.86) / 0.14)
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

fn hash_f32(mut seed: u32) -> f32 {
    seed = (seed ^ (seed >> 16)).wrapping_mul(0x045d_9f3b);
    seed = (seed ^ (seed >> 16)).wrapping_mul(0x045d_9f3b);
    (seed ^ (seed >> 16)) as f32 / u32::MAX as f32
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

/// Braille sub-pixels with per-dot luminance.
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

    /// The Braille character and average brightness of each lit cell, row by row.
    pub(super) fn cells(&self) -> Vec<Vec<Option<(char, f32)>>> {
        const BITS: [[u32; 4]; 2] = [[0x01, 0x02, 0x04, 0x40], [0x08, 0x10, 0x20, 0x80]];
        (0..self.height / 4)
            .map(|row| {
                (0..self.width / 2)
                    .map(|column| {
                        let mut bits = 0;
                        let mut sum = 0.0_f32;
                        let mut count = 0u32;
                        for (dx, column_bits) in BITS.iter().enumerate() {
                            for (dy, bit) in column_bits.iter().enumerate() {
                                let dot = self.dots[(row * 4 + dy) * self.width + column * 2 + dx];
                                if dot >= 0.0 {
                                    bits |= bit;
                                    sum += dot;
                                    count += 1;
                                }
                            }
                        }
                        (bits != 0).then(|| {
                            (
                                char::from_u32(0x2800 + bits).unwrap_or(' '),
                                sum / count.max(1) as f32,
                            )
                        })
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
                let lit = brightness + flash * (1.0 - brightness) * 0.7;
                let color = mix(ramp(lit), LIME, flash * 0.35);
                if let Some(target) = buffer.cell_mut((area.x + dx, area.y + dy)) {
                    target
                        .set_char(symbol)
                        .set_style(Style::new().fg(rgb(color)));
                }
            }
        }
    }
}

/// Rasterize the NVIDIA eye: sweeps in from the left with particle convergence
/// over 1.25 s, then locks dead-flat with a diagonal sheen synced to the wordmark.
pub(super) fn emblem(columns: u16, rows: u16, pose: Pose) -> Canvas {
    let mut canvas = Canvas::new(columns, rows);
    if columns == 0 || rows == 0 {
        return canvas;
    }
    let (width, height) = (canvas.width, canvas.height);

    // One-sided sweeping spin & glide-in from the left (0..1.25 s), then dead-flat.
    // Settled test frames (time == 0.0) draw flat and crisp.
    const SETTLE: f32 = 1.25;
    let (yaw, pitch, slide_x) = if pose.time > 0.0 && pose.time < SETTLE {
        let p = (pose.time / SETTLE).clamp(0.0, 1.0);
        let rem = (1.0 - p).powf(3.2);
        (-0.95 * rem, 0.22 * rem, -0.32 * rem)
    } else {
        (0.0, 0.0, 0.0)
    };

    let right = rotate([1.0, 0.0, 0.0], pitch, yaw, 0.0);
    let up = rotate([0.0, 1.0, 0.0], pitch, yaw, 0.0);
    let normal = rotate([0.0, 0.0, 1.0], pitch, yaw, 0.0);

    const CAMERA_Z: f32 = 3.6;
    const FOCAL: f32 = 2.6;
    let camera: Vector = [-slide_x, 0.0, CAMERA_Z];
    let cam_dot_n = dot(camera, normal);

    let aspect = width as f32 / height as f32;
    let half_w = 1.14_f32;
    let half_h = half_w / 1.51;

    // Brief 0.42 s particle convergence on launch.
    let assemble = if pose.time > 0.0 && pose.time < 0.42 {
        let q = (pose.time / 0.42).clamp(0.0, 1.0);
        1.0 - (1.0 - q).powi(3)
    } else {
        1.0
    };

    // Synced with hero::shimmer's period (132 cols @ 28 cols/s) and matching its
    // exact top-right -> bottom-left (/) diagonal angle via `u - v * 0.45`.
    // Exact same world-space beam as hero::shimmer (eye cols 0..28, gap 28..30,
    // wordmark cols 30..102, span 162 @ 28 cols/s) so one continuous light sweep
    // glides from the NVIDIA eye straight into NEMOCLAW.
    let beam_pos = (pose.time * 28.0).rem_euclid(162.0) - 24.0;
    let scan_pos = (pose.time * 2.2).sin() * 1.05;

    for py in 0..height {
        let sy = (1.0 - 2.0 * (py as f32 + 0.5) / height as f32) * 0.78;
        for px in 0..width {
            let sx = (2.0 * (px as f32 + 0.5) / width as f32 - 1.0) * 0.78 * (aspect / 1.51);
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

            let depth = ((hit[2] + 0.45) / 0.90).clamp(0.0, 1.0);
            let world_col = px as f32 * 0.5;
            let world_row = py as f32 * 0.25;
            let d_sheen = (world_col + world_row * 1.6 - beam_pos) / 5.5;
            let sheen = (-d_sheen * d_sheen).exp() * 0.65;
            let center_dist = ((u + 0.14).powi(2) + (v - 0.04).powi(2)).sqrt();
            let core_glow = (1.0 - center_dist * 0.9).clamp(0.0, 1.0) * 0.18;
            let scan = if pose.scanning {
                let d_scan = (u - scan_pos) / 0.16;
                (-d_scan * d_scan).exp() * 0.58
            } else {
                0.0
            };
            let lum = (0.36 + depth * 0.30 + core_glow + sheen + scan).clamp(0.36, 1.0);

            if assemble < 1.0 {
                let seed =
                    (px as u32).wrapping_mul(73_856_093) ^ (py as u32).wrapping_mul(19_349_663);
                let ox = (hash_f32(seed) - 0.5) * 14.0 * (1.0 - assemble);
                let oy = (hash_f32(seed ^ 0x9e37_79b9) - 0.5) * 10.0 * (1.0 - assemble);
                let tx = (px as f32 + ox).round() as isize;
                let ty = (py as f32 + oy).round() as isize;
                if tx >= 0 && ty >= 0 {
                    canvas.plot(
                        tx as usize,
                        ty as usize,
                        (lum + (1.0 - assemble) * 0.4).min(1.0),
                    );
                }
            } else {
                canvas.plot(px, py, lum);
            }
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
    fn the_emblem_draws_braille_inside_its_canvas_and_sweeps_in_over_time() {
        let pose = |time| Pose {
            time,
            angle: time,
            flash: 0.0,
            scanning: false,
        };
        let sweeping = emblem(28, 8, pose(0.35)).cells();
        let settled = emblem(28, 8, pose(1.5)).cells();
        assert_eq!(settled.len(), 8);
        assert!(settled.iter().all(|row| row.len() == 28));
        assert!(
            settled
                .iter()
                .flatten()
                .flatten()
                .all(|(symbol, _)| ('\u{2801}'..='\u{28ff}').contains(symbol))
        );
        assert!(lit(28, 8, pose(1.5)) > 70, "the emblem is barely visible");
        assert_ne!(sweeping, settled, "the emblem does not sweep into place");
    }

    #[test]
    fn scanning_sweeps_a_beam_across_the_emblem() {
        let pose = Pose {
            time: 1.5,
            angle: 1.5,
            flash: 0.0,
            scanning: true,
        };
        let scanning = emblem(28, 8, pose).cells();
        let calm = emblem(
            28,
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

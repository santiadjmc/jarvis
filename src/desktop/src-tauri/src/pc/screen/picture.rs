use std::io::Cursor;

use image::codecs::jpeg::JpegEncoder;
use image::imageops::{self, FilterType};
use image::{ImageFormat, Rgba, RgbaImage};

use super::super::wm::Rect;

const JPEG_QUALITY: u8 = 85;
const BLANK: Rgba<u8> = Rgba([16, 16, 16, 255]);
const MAX_PIXELS: u64 = 160_000_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Format {
    Png,
    Jpeg,
}

impl Format {
    pub fn mime(self) -> &'static str {
        match self {
            Format::Png => "image/png",
            Format::Jpeg => "image/jpeg",
        }
    }
}

pub fn decode(bytes: &[u8]) -> Result<RgbaImage, String> {
    let reader = image::ImageReader::new(Cursor::new(bytes))
        .with_guessed_format()
        .map_err(|e| format!("the screenshot could not be read: {e}"))?;
    let (width, height) = reader
        .into_dimensions()
        .map_err(|e| format!("the screenshot could not be read: {e}"))?;
    if u64::from(width) * u64::from(height) > MAX_PIXELS {
        return Err(format!("the screenshot is too large ({width}x{height})"));
    }
    image::load_from_memory(bytes)
        .map(|image| image.to_rgba8())
        .map_err(|e| format!("the screenshot could not be read: {e}"))
}

pub fn intersect(a: Rect, b: Rect) -> Option<Rect> {
    let left = a.x.max(b.x);
    let top = a.y.max(b.y);
    let right = (a.x + a.width).min(b.x + b.width);
    let bottom = (a.y + a.height).min(b.y + b.height);
    (right > left && bottom > top).then_some(Rect {
        x: left,
        y: top,
        width: right - left,
        height: bottom - top,
    })
}

pub fn union(rects: &[Rect]) -> Option<Rect> {
    let mut iter = rects.iter().filter(|r| r.width > 0.0 && r.height > 0.0);
    let first = *iter.next()?;
    let (mut left, mut top) = (first.x, first.y);
    let (mut right, mut bottom) = (first.x + first.width, first.y + first.height);
    for r in iter {
        left = left.min(r.x);
        top = top.min(r.y);
        right = right.max(r.x + r.width);
        bottom = bottom.max(r.y + r.height);
    }
    Some(Rect {
        x: left,
        y: top,
        width: right - left,
        height: bottom - top,
    })
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Frame {
    pub bounds: Rect,
    pub ratio: f64,
}

impl Frame {
    pub fn new(bounds: Rect, image_width: u32) -> Self {
        let ratio = if bounds.width > 0.0 {
            f64::from(image_width) / bounds.width
        } else {
            1.0
        };
        Self { bounds, ratio }
    }

    pub fn pixels(&self, area: Rect, image: &RgbaImage) -> Option<(u32, u32, u32, u32)> {
        let area = intersect(area, self.bounds)?;
        let left = ((area.x - self.bounds.x) * self.ratio).floor().max(0.0) as u32;
        let top = ((area.y - self.bounds.y) * self.ratio).floor().max(0.0) as u32;
        let right =
            (((area.x + area.width - self.bounds.x) * self.ratio).ceil() as u32).min(image.width());
        let bottom = (((area.y + area.height - self.bounds.y) * self.ratio).ceil() as u32)
            .min(image.height());
        (right > left && bottom > top).then_some((left, top, right - left, bottom - top))
    }
}

pub fn blank(image: &mut RgbaImage, frame: &Frame, area: Rect) -> bool {
    let Some((left, top, width, height)) = frame.pixels(area, image) else {
        return false;
    };
    for y in top..top + height {
        for x in left..left + width {
            image.put_pixel(x, y, BLANK);
        }
    }
    true
}

pub fn crop(image: &RgbaImage, frame: &Frame, area: Rect) -> Option<(RgbaImage, Rect)> {
    let (left, top, width, height) = frame.pixels(area, image)?;
    let covered = Rect {
        x: frame.bounds.x + f64::from(left) / frame.ratio,
        y: frame.bounds.y + f64::from(top) / frame.ratio,
        width: f64::from(width) / frame.ratio,
        height: f64::from(height) / frame.ratio,
    };
    Some((
        imageops::crop_imm(image, left, top, width, height).to_image(),
        covered,
    ))
}

pub fn fit(image: RgbaImage, long_edge: u32) -> RgbaImage {
    let longest = image.width().max(image.height());
    if longest <= long_edge || longest == 0 {
        return image;
    }
    let factor = f64::from(long_edge) / f64::from(longest);
    let width = ((f64::from(image.width()) * factor).round() as u32).max(1);
    let height = ((f64::from(image.height()) * factor).round() as u32).max(1);
    imageops::resize(&image, width, height, FilterType::Lanczos3)
}

pub fn encode(image: &RgbaImage, format: Format) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    match format {
        Format::Png => image
            .write_to(&mut Cursor::new(&mut out), ImageFormat::Png)
            .map_err(|e| format!("could not encode the screenshot: {e}"))?,
        Format::Jpeg => {
            let rgb = image::DynamicImage::ImageRgba8(image.clone()).to_rgb8();
            JpegEncoder::new_with_quality(&mut out, JPEG_QUALITY)
                .encode_image(&rgb)
                .map_err(|e| format!("could not encode the screenshot: {e}"))?;
        }
    }
    Ok(out)
}

#[cfg(test)]
pub fn solid(width: u32, height: u32, color: [u8; 4]) -> RgbaImage {
    RgbaImage::from_pixel(width, height, Rgba(color))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rect(x: f64, y: f64, width: f64, height: f64) -> Rect {
        Rect {
            x,
            y,
            width,
            height,
        }
    }

    #[test]
    fn intersect_and_union_behave() {
        assert_eq!(
            intersect(rect(0.0, 0.0, 10.0, 10.0), rect(5.0, 5.0, 10.0, 10.0)),
            Some(rect(5.0, 5.0, 5.0, 5.0))
        );
        assert_eq!(
            intersect(rect(0.0, 0.0, 10.0, 10.0), rect(10.0, 0.0, 5.0, 5.0)),
            None
        );
        assert_eq!(
            union(&[
                rect(0.0, 0.0, 1920.0, 1080.0),
                rect(1920.0, 0.0, 1280.0, 1024.0)
            ]),
            Some(rect(0.0, 0.0, 3200.0, 1080.0))
        );
        assert_eq!(union(&[]), None);
    }

    #[test]
    fn a_frame_maps_desktop_units_to_pixels_with_a_ratio() {
        let image = solid(3840, 2160, [255, 255, 255, 255]);
        let frame = Frame::new(rect(0.0, 0.0, 1920.0, 1080.0), 3840);
        assert_eq!(frame.ratio, 2.0);
        assert_eq!(
            frame.pixels(rect(100.0, 50.0, 200.0, 100.0), &image),
            Some((200, 100, 400, 200))
        );
        assert_eq!(frame.pixels(rect(5000.0, 0.0, 10.0, 10.0), &image), None);
    }

    #[test]
    fn blanking_only_touches_the_requested_area() {
        let mut image = solid(100, 100, [255, 255, 255, 255]);
        let frame = Frame::new(rect(0.0, 0.0, 100.0, 100.0), 100);
        assert!(blank(&mut image, &frame, rect(10.0, 10.0, 20.0, 20.0)));
        assert_eq!(image.get_pixel(15, 15), &BLANK);
        assert_eq!(image.get_pixel(5, 5), &Rgba([255, 255, 255, 255]));
        assert_eq!(image.get_pixel(30, 30), &Rgba([255, 255, 255, 255]));
        assert!(!blank(&mut image, &frame, rect(500.0, 500.0, 5.0, 5.0)));
    }

    #[test]
    fn crop_reports_the_area_it_really_covers() {
        let image = solid(200, 100, [1, 2, 3, 255]);
        let frame = Frame::new(rect(100.0, 50.0, 200.0, 100.0), 200);
        let (cropped, covered) = crop(&image, &frame, rect(150.0, 60.0, 400.0, 30.0)).unwrap();
        assert_eq!((cropped.width(), cropped.height()), (150, 30));
        assert_eq!(covered, rect(150.0, 60.0, 150.0, 30.0));
    }

    #[test]
    fn fit_shrinks_to_the_long_edge_and_never_enlarges() {
        let big = solid(2560, 1440, [0, 0, 0, 255]);
        let small = fit(big, 1280);
        assert_eq!((small.width(), small.height()), (1280, 720));
        let kept = fit(solid(800, 600, [0, 0, 0, 255]), 1280);
        assert_eq!((kept.width(), kept.height()), (800, 600));
    }

    #[test]
    fn encoded_images_decode_back() {
        let image = solid(64, 32, [10, 200, 30, 255]);
        for format in [Format::Png, Format::Jpeg] {
            let bytes = encode(&image, format).unwrap();
            let back = decode(&bytes).unwrap();
            assert_eq!((back.width(), back.height()), (64, 32));
        }
        assert!(decode(b"not an image").is_err());
        assert_eq!(Format::Jpeg.mime(), "image/jpeg");
    }
}

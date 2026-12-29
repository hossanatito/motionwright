//! Still pictures: how large they are, and a smaller copy of a large one for the window.

use std::fs::File;
use std::io::{self, BufReader, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

use crate::MediaError;
use crate::cache::{self, Content, Work};
use crate::ffmpeg::{self, Lane, Making, PictureFormat, args, input_arguments};
use crate::probe::Probe;

/// More are refused. Decoded, this many take a gigabyte.
const MOST_PIXELS: u64 = 250_000_000;
/// The longer side of what the window shows, in pixels.
const LONGEST_SIDE: u32 = 3840;
/// A larger file gets a copy too, whatever its sides are.
const LARGEST_FILE: u64 = 20_000_000;

/// The width and the height as they are written in the file, without decoding it.
pub(crate) fn size(file: &Path, format: PictureFormat) -> Result<(u32, u32), MediaError> {
    let file = File::open(file).map_err(MediaError::reading)?;
    let size = read_size(&mut BufReader::new(file), format);
    size.map_err(|error| match error.kind() {
        // It is cut off, or is something else after its first bytes.
        io::ErrorKind::UnexpectedEof | io::ErrorKind::InvalidData => MediaError::Unknown,
        _ => MediaError::reading(error),
    })
}

fn bytes<const N: usize>(file: &mut (impl Read + Seek), at: u64) -> io::Result<[u8; N]> {
    let mut bytes = [0; N];
    file.seek(SeekFrom::Start(at))?;
    file.read_exact(&mut bytes)?;
    Ok(bytes)
}

fn read_size(file: &mut (impl Read + Seek), format: PictureFormat) -> io::Result<(u32, u32)> {
    match format {
        PictureFormat::Png => {
            let width = u32::from_be_bytes(bytes(file, 16)?);
            Ok((width, u32::from_be_bytes(bytes(file, 20)?)))
        }
        PictureFormat::Bmp => {
            let width = i32::from_le_bytes(bytes(file, 18)?);
            // One that is stored from top to bottom has a height below 0.
            let height = i32::from_le_bytes(bytes(file, 22)?);
            Ok((width.unsigned_abs(), height.unsigned_abs()))
        }
        PictureFormat::Webp => match &bytes::<4>(file, 12)? {
            b"VP8X" => {
                let [a, b, c, d, e, f] = bytes(file, 24)?;
                let side = |bytes| u32::from_le_bytes(bytes) + 1;
                Ok((side([a, b, c, 0]), side([d, e, f, 0])))
            }
            b"VP8L" => {
                let both = u32::from_le_bytes(bytes(file, 21)?);
                Ok(((both & 0x3fff) + 1, (both >> 14 & 0x3fff) + 1))
            }
            _ => {
                let [a, b, c, d] = bytes(file, 26)?;
                let side = |bytes| u32::from(u16::from_le_bytes(bytes) & 0x3fff);
                Ok((side([a, b]), side([c, d])))
            }
        },
        PictureFormat::Jpeg => {
            let mut place = 2;
            loop {
                let [mark, kind, a, b] = bytes(file, place)?;
                if mark != 0xff {
                    return Err(io::ErrorKind::InvalidData.into());
                }
                if kind == 0xff {
                    // Any number of these may stand before a part.
                    place += 1;
                    continue;
                }
                // The parts that begin a picture. The three others are tables.
                if (0xc0..=0xcf).contains(&kind) && !matches!(kind, 0xc4 | 0xc8 | 0xcc) {
                    let [a, b, c, d] = bytes(file, place + 5)?;
                    let side = |bytes| u32::from(u16::from_be_bytes(bytes));
                    return Ok((side([c, d]), side([a, b])));
                }
                place += 2 + u64::from(u16::from_be_bytes([a, b]));
            }
        }
    }
}

/// Refuses a picture that nobody should decode.
pub(crate) fn check(file: &Path, format: PictureFormat) -> Result<(), MediaError> {
    let (width, height) = size(file, format)?;
    if u64::from(width) * u64::from(height) > MOST_PIXELS {
        return Err(MediaError::LargePicture);
    }
    Ok(())
}

/// Whether the window gets a smaller copy, because it holds a picture in memory as a whole.
/// The size is that in the file, or upright.
pub(crate) fn needs_copy((width, height): (u32, u32), bytes: u64) -> bool {
    width.max(height) > LONGEST_SIDE || bytes > LARGEST_FILE
}

/// Whether the file can say how the camera was held in a way that FFmpeg heeds and the window does
/// not, so that it would show the picture as it lies in the file. A copy stands upright.
///
/// It reads a few bytes for each part of the file. Ask `needs_copy` first: then the file has at
/// most `LARGEST_FILE` bytes.
pub(crate) fn can_lie_wrong(file: &Path, format: PictureFormat) -> bool {
    // A file that ends too early, or cannot be read, has told all that it can.
    File::open(file).is_ok_and(|mut file| has_unheeded_turn(&mut file, format).unwrap_or(false))
}

/// A sound picture has far fewer parts than this. One with more gets a copy without more reading.
const MOST_PARTS: usize = 20_000;
/// The text in which ImageMagick keeps the EXIF data of a PNG.
const EXIF_TEXT: &[u8; 22] = b"Raw profile type exif\0";

/// What FFmpeg 9.0.2 heeds and Chrome 159 does not. The lengths in the file only say where the
/// next part is looked for, and each step goes ahead, so a wrong one leads past the end at worst.
fn has_unheeded_turn(file: &mut (impl Read + Seek), format: PictureFormat) -> io::Result<bool> {
    match format {
        PictureFormat::Png => {
            let (mut place, mut is_picture_read) = (8, false);
            for _ in 0..MOST_PARTS {
                let [a, b, c, d, name @ ..] = bytes::<8>(file, place)?;
                match &name {
                    // Chrome heeds it only before the picture.
                    b"eXIf" if is_picture_read => return Ok(true),
                    b"tEXt" | b"zTXt" if &bytes(file, place + 8)? == EXIF_TEXT => return Ok(true),
                    b"IDAT" => is_picture_read = true,
                    b"IEND" => return Ok(false),
                    _ => {}
                }
                // The length, the name and the checksum have 4 bytes each.
                place += 12 + u64::from(u32::from_be_bytes([a, b, c, d]));
            }
        }
        PictureFormat::Webp => {
            // FFmpeg goes on to the end of the file, whatever its beginning says.
            let mut place = 12;
            for _ in 0..MOST_PARTS {
                let [name @ .., a, b, c, d] = bytes::<8>(file, place)?;
                if &name == b"EXIF" {
                    return Ok(true);
                }
                // One byte more makes an odd length even.
                let length = u64::from(u32::from_le_bytes([a, b, c, d]));
                place += 8 + length + length % 2;
            }
        }
        PictureFormat::Jpeg | PictureFormat::Bmp => return Ok(false),
    }
    Ok(true)
}

/// Parts of a name in the cache, of a copy that is see-through and of one that is not. The
/// number goes up when the way of making it changes.
pub(crate) const NAMES: [&str; 2] = ["picture1-3840.png", "picture1-3840.jpg"];

/// The size of the copy, upright.
fn copy_size(probe: &Probe) -> (u32, u32) {
    let (width, height) = (probe.width.unwrap_or(1), probe.height.unwrap_or(1));
    let longest = width.max(height);
    let share = f64::from(LONGEST_SIDE.min(longest)) / f64::from(longest);
    let side = |side: u32| ((f64::from(side) * share).round() as u32).max(1);
    (side(width), side(height))
}

/// How many bytes the copy may take at most.
pub(crate) fn expected_bytes(probe: &Probe) -> u64 {
    let (width, height) = copy_size(probe);
    let a_pixel = if probe.is_see_through { 4 } else { 1 };
    u64::from(width) * u64::from(height) * a_pixel
}

/// Makes the copy, if it is not there.
pub(crate) async fn make(
    work: &Work<'_>,
    source: &Path,
    content: &Content,
    probe: &Probe,
) -> Result<PathBuf, MediaError> {
    // As `copy_size` has it, but from the picture that is there, so it is never squashed.
    let side = |side: &str| format!("'max(1,round({side}*min(1,{LONGEST_SIDE}/max(iw,ih))))'");
    let scale = format!("scale={}:{}:flags=lanczos", side("iw"), side("ih"));
    let (name, filters, codec) = if probe.is_see_through {
        (NAMES[0], format!("{scale},format=rgba"), &["png"][..])
    } else {
        // JPEG has its own colours, those of the older standard in their full range.
        let filters =
            format!("{scale}:out_color_matrix=smpte170m:out_range=pc,format=yuvj444p,setsar=1");
        (NAMES[1], filters, &["mjpeg", "-q:v", "2"][..])
    };
    let mut output = args(["-map", "0:v:0", "-frames:v", "1", "-vf", &filters, "-c:v"]);
    output.extend(codec.iter().map(Into::into));
    output.extend(args(["-f", "image2pipe"]));
    let making = Making {
        threads: 2,
        input: input_arguments(source, probe.picture),
        output,
    };
    let make = |part: PathBuf, stop| async move {
        ffmpeg::make(work.tools, making, &part, &stop, |_| {}).await?;
        ffmpeg::check_not_empty(&part)
    };
    let made = content.made(work.project, name);
    cache::make(
        work,
        made,
        Lane::small_things(),
        expected_bytes(probe),
        make,
    )
    .await
}

#[cfg(test)]
mod tests {
    use std::io::Cursor;

    use super::*;

    #[test]
    fn the_size_is_read_from_the_first_bytes() {
        let read = |content: &[u8], format| read_size(&mut Cursor::new(content), format);
        // As `cwebp` writes them, of 300 by 200 pixels.
        let webp =
            |kind: &[u8], rest: &[u8]| [b"RIFF\0\0\0\0WEBP", kind, b"\0\0\0\0", rest].concat();
        let simple = webp(b"VP8 ", b"\0\0\0\x9d\x01\x2a\x2c\x01\xc8\0");
        let both: u32 = 299 | 199 << 14;
        let lossless = webp(b"VP8L", &[&[0x2f][..], &both.to_le_bytes()].concat());
        let extended = webp(b"VP8X", b"\0\0\0\0\x2b\x01\0\xc7\0\0");
        for webp in [simple, lossless, extended] {
            assert_eq!(read(&webp, PictureFormat::Webp).unwrap(), (300, 200));
        }
        let jpeg = b"\xff\xd8\xff\xe1\0\x04ab\xff\xff\xc4\0\x02\xff\xc0\0\x0b\x08\0\xc8\x01\x2c";
        assert_eq!(read(jpeg, PictureFormat::Jpeg).unwrap(), (300, 200));
        assert!(read(&jpeg[..12], PictureFormat::Jpeg).is_err());
        assert!(read(b"\xff\xd8\xff\xe1\0\x02nonsense", PictureFormat::Jpeg).is_err());
    }

    /// Counts what is read.
    struct Counted(Cursor<Vec<u8>>, usize);

    impl Read for Counted {
        fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
            let read = self.0.read(buffer)?;
            self.1 += read;
            Ok(read)
        }
    }

    impl Seek for Counted {
        fn seek(&mut self, place: SeekFrom) -> io::Result<u64> {
            self.0.seek(place)
        }
    }

    /// Whether a turn is found, or `None` if the file ends too early, and how much was read.
    fn look_for_turn(content: Vec<u8>, format: PictureFormat) -> (Option<bool>, usize) {
        let mut file = Counted(Cursor::new(content), 0);
        let found = has_unheeded_turn(&mut file, format).ok();
        (found, file.1)
    }

    #[test]
    fn a_turn_that_the_window_would_miss_is_found_without_reading_the_picture() {
        let part = |name: &[u8], content: &[u8]| {
            let length = (content.len() as u32).to_be_bytes();
            [&length[..], name, content, b"\0\0\0\0"].concat()
        };
        let png = |parts: &[&[u8]]| [b"\x89PNG\r\n\x1a\n", &parts.concat()[..]].concat();
        let picture = part(b"IDAT", &vec![7; 5_000_000]);
        let (turn, end) = (part(b"eXIf", b"MM"), part(b"IEND", b""));
        let text = |name: &[u8]| part(name, b"Raw profile type exif\0\0and more");
        let other = part(b"tEXt", b"Title\0Raw profile type exif");
        for (parts, expected) in [
            (vec![&picture, &turn, &end], true),
            (vec![&text(b"tEXt"), &picture, &end], true),
            (vec![&picture, &picture, &text(b"zTXt"), &end], true),
            // The window turns this one itself.
            (vec![&turn, &other, &picture, &end], false),
            // FFmpeg reads no further than the end either.
            (vec![&picture, &end, &turn], false),
        ] {
            let parts: Vec<_> = parts.into_iter().map(|part| &part[..]).collect();
            let (found, read) = look_for_turn(png(&parts), PictureFormat::Png);
            assert_eq!(found, Some(expected));
            assert!(read < 200, "{read}");
        }

        let part = |name: &[u8], content: &[u8]| {
            let length = (content.len() as u32).to_le_bytes();
            [name, &length, content].concat()
        };
        // Of an odd length, so a byte follows that says nothing.
        let picture = [part(b"VP8 ", &vec![7; 4_999_999]), vec![0]].concat();
        let webp = [&b"RIFF\0\0\0\0WEBP"[..], &picture, &part(b"EXIF", b"MM")].concat();
        let (found, read) = look_for_turn(webp, PictureFormat::Webp);
        assert_eq!(found, Some(true));
        assert!(read < 200, "{read}");
    }

    #[test]
    fn a_damaged_file_does_not_hold_up_the_look_for_a_turn() {
        let png = |rest: &[u8]| [b"\x89PNG\r\n\x1a\n", rest].concat();
        let webp = |rest: &[u8]| [b"RIFF\0\0\0\0WEBP", rest].concat();
        for (content, format) in [
            (png(b"\xff\xff\xff\xffIDATabc"), PictureFormat::Png),
            (png(b"\0\0\0\x02tEXtab"), PictureFormat::Png),
            (png(b""), PictureFormat::Png),
            (webp(b"VP8 \xff\xff\xff\xffabc"), PictureFormat::Webp),
            (webp(b"VP8"), PictureFormat::Webp),
        ] {
            assert_eq!(look_for_turn(content, format).0, None);
        }
        // Nothing but empty parts: it gets a copy, and is not read as a whole.
        for format in [PictureFormat::Png, PictureFormat::Webp] {
            let (found, read) = look_for_turn(vec![0; 5_000_000], format);
            assert_eq!((found, read), (Some(true), 8 * MOST_PARTS));
        }
    }
}

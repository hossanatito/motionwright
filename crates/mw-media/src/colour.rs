//! Bringing a video's colours to BT.709, the colours of the preview and of the MP4.

use serde::{Deserialize, Serialize};

/// How a video says that its colours are meant, in FFmpeg's words. Empty or `unknown` when it
/// says nothing.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Colour {
    pub range: String,
    pub matrix: String,
    pub transfer: String,
    pub primaries: String,
    /// The height of the picture as it lies in the file, before it is turned.
    pub lines: u32,
}

/// A video of fewer lines that does not tell its colours is taken for one of the older standard,
/// BT.601. That is the rule of the browser in which the window runs, measured in Chrome 159: it
/// goes by the lines alone, also when they are the longer side, and also for a turned video.
const HD_LINES: u32 = 720;

fn is_told(field: &str) -> bool {
    !matches!(field, "" | "unknown")
}

impl Colour {
    fn guess(&self) -> &'static str {
        if self.lines < HD_LINES {
            "smpte170m"
        } else {
            "bt709"
        }
    }

    /// The matrix that the colours are meant with, in FFmpeg's words, also when the video does not
    /// say so.
    pub fn matrix(&self) -> &str {
        if is_told(&self.matrix) {
            &self.matrix
        } else {
            self.guess()
        }
    }

    /// Whether the window shows the video with its right colours. It heeds what the video says
    /// only if that is complete, and otherwise guesses.
    pub fn is_shown_right(&self) -> bool {
        let is = |field: &str, wanted: &str| !is_told(field) || field == wanted;
        let is_complete = [&self.matrix, &self.transfer, &self.primaries]
            .iter()
            .all(|field| is_told(field));
        let is_guessed_right = self.matrix() == self.guess();
        is(&self.range, "tv")
            && is(&self.matrix, "bt709")
            && is(&self.transfer, "bt709")
            && is(&self.primaries, "bt709")
            && (is_complete || is_guessed_right)
    }

    /// HDR, as iPhones (HLG) and many cameras (PQ) film.
    pub fn is_hdr(&self) -> bool {
        matches!(self.transfer.as_str(), "arib-std-b67" | "smpte2084")
    }

    /// More colours than BT.709 has. P3 is what iPhones film in without HDR.
    fn is_wide(&self) -> bool {
        self.primaries.starts_with("bt2020") || self.primaries == "smpte432"
    }

    /// Whether `to_bt709` works with floats, for which FFmpeg needs far more memory and time.
    pub fn takes_floats(&self) -> bool {
        self.is_hdr() || self.is_wide()
    }

    /// The FFmpeg filters, joined with commas, that bring a picture to 8-bit 4:2:0 BT.709 and
    /// mark it so. The export has to use the same ones, or it does not match the preview. They are
    /// slow for HDR, so scale the picture down before them.
    pub fn to_bt709(&self) -> String {
        // The name of a colour goes into the filters only if it is one of these, so nothing that a
        // file says of itself does.
        let known =
            |field: &str, names: &[&'static str]| names.iter().copied().find(|name| *name == field);
        let mut filters = Vec::new();
        if self.takes_floats() {
            let transfer = known(
                &self.transfer,
                &[
                    "arib-std-b67",
                    "smpte2084",
                    "bt2020-10",
                    "bt2020-12",
                    "iec61966-2-1",
                ],
            );
            let matrix = known(&self.matrix, &["bt2020nc", "bt2020c", "bt709", "smpte170m"]);
            let usual = if self.primaries == "smpte432" {
                "bt709"
            } else {
                "bt2020nc"
            };
            let primaries = known(&self.primaries, &["bt2020", "smpte432", "bt709"]);
            let range = known(&self.range, &["tv", "pc"]);
            filters.push(format!(
                // 203 nits is what BT.2408 makes the white of HDR. It becomes a little less than
                // the white of the screen, so that there is room for what shines.
                "zscale=tin={}:min={}:pin={}:rin={}:t=linear:npl=203",
                transfer.unwrap_or("bt709"),
                matrix.unwrap_or(usual),
                primaries.unwrap_or("bt2020"),
                range.unwrap_or("tv"),
            ));
            filters.push("format=gbrpf32le,zscale=p=bt709".into());
            if self.is_hdr() {
                filters.push("tonemap=mobius:desat=0".into());
            }
            filters.push("zscale=t=bt709:m=bt709:r=tv".into());
        } else {
            let old = ["smpte170m", "bt470bg", "fcc", "smpte240m"];
            let matrix = known(self.matrix(), &old).unwrap_or("bt709");
            filters.push(format!(
                "scale=in_color_matrix={matrix}:out_color_matrix=bt709:out_range=tv"
            ));
        }
        filters.push("format=yuv420p".into());
        filters.push(
            "setparams=range=tv:colorspace=bt709:color_trc=bt709:color_primaries=bt709".into(),
        );
        filters.join(",")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_missing_matrix_goes_by_the_lines() {
        let colour = |lines, matrix: &str, others: &str| Colour {
            matrix: matrix.into(),
            transfer: others.into(),
            primaries: others.into(),
            lines,
            ..Colour::default()
        };
        assert_eq!(colour(719, "unknown", "").matrix(), "smpte170m");
        assert_eq!(colour(720, "", "").matrix(), "bt709");
        assert_eq!(colour(360, "bt709", "").matrix(), "bt709");
        assert!(colour(360, "", "").is_shown_right());
        assert!(colour(360, "bt709", "bt709").is_shown_right());
        assert!(!colour(360, "bt709", "").is_shown_right());
        assert!(!colour(1080, "smpte170m", "").is_shown_right());
        assert!(colour(1080, "bt709", "").is_shown_right());
    }
}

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
}

impl Colour {
    /// BT.709, or nothing that says otherwise.
    pub fn is_bt709(&self) -> bool {
        let is = |field: &str, wanted: &str| matches!(field, "" | "unknown") || field == wanted;
        is(&self.range, "tv")
            && is(&self.matrix, "bt709")
            && is(&self.transfer, "bt709")
            && is(&self.primaries, "bt709")
    }

    /// HDR, as iPhones (HLG) and many cameras (PQ) film.
    pub fn is_hdr(&self) -> bool {
        matches!(self.transfer.as_str(), "arib-std-b67" | "smpte2084")
    }

    /// The FFmpeg filters, joined with commas, that bring a picture to 8-bit 4:2:0 BT.709 and
    /// mark it so. The export has to use the same ones, or it does not match the preview. They are
    /// slow for HDR, so scale the picture down before them.
    pub fn to_bt709(&self) -> String {
        // The name of a colour goes into the filters only if it is one of these, so nothing that a
        // file says of itself does.
        let known =
            |field: &str, names: &[&'static str]| names.iter().copied().find(|name| *name == field);
        let is_wide = self.primaries.starts_with("bt2020");
        let mut filters = Vec::new();
        if self.is_hdr() || is_wide {
            let transfer = known(
                &self.transfer,
                &["arib-std-b67", "smpte2084", "bt2020-10", "bt2020-12"],
            );
            let matrix = known(&self.matrix, &["bt2020nc", "bt2020c", "bt709"]);
            let primaries = known(&self.primaries, &["bt2020", "smpte432", "bt709"]);
            let range = known(&self.range, &["tv", "pc"]);
            filters.push(format!(
                // 203 nits is what BT.2408 makes the white of HDR. It becomes a little less than
                // the white of the screen, so that there is room for what shines.
                "zscale=tin={}:min={}:pin={}:rin={}:t=linear:npl=203",
                transfer.unwrap_or("bt709"),
                matrix.unwrap_or("bt2020nc"),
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
            let matrix = known(&self.matrix, &old).unwrap_or("bt709");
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

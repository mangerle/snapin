//! Snapin 文本排版、光栅化与截图美化渲染。

pub mod beautify;
mod error;
mod layout;
mod measure;
mod raster;
pub mod text;

pub use beautify::render_beautified;
pub use error::RenderError;
pub use layout::CenteredTextOptions;
pub use measure::{SelectionRect, TextInputMetrics};
pub use raster::{
    demultiply_rgba_pixel, pixmap_into_rgba_image, premultiply_rgba_pixel, rgba_image_to_pixmap,
};
pub use snapin_foundation::beautify::{BeautifyBackground, BeautifyOptions, SocialSize};
pub use text::{
    with_thread_local_text_renderer, StyledTextDrawOptions, TextBoxOptions, TextDrawOptions,
    TextMeasureOptions, TextRenderer, TextStyleOptions,
};

//! 截图全屏窗口呈现器与底层双缓冲光栅化表面管理。

use super::presenter_support::{covering_pixel_bounds, scale_pixmap_to, selected_annotation_view};
use crate::error::UiError;
use crate::paster::surface::PasterSurface;
use crate::snipper::canvas::SnipperCanvas;
use crate::snipper::magnifier::MagnifierViewport;
use crate::snipper::selection::{Rect, SelectionState};
use crate::snipper::window::events::SnipperState;
use image::RgbaImage;
use std::num::NonZeroU32;
use std::sync::Arc;
use tiny_skia::Pixmap;
use winit::window::Window;

/// 放大镜配置签名：任一字段变化都会改变卡片外观或尺寸，必须回退到全量重绘。
type MagnifierSignature = (bool, u32, bool, f32);

/// 上一帧光标覆盖层快照，用于判断能否只重绘局部脏区并精确恢复旧像素。
#[derive(Clone, Copy)]
struct OverlaySnapshot {
    /// 上一帧悬停的窗口；悬停切换会改变整块高亮区域，必须全量重绘
    hovered_window: Option<Rect>,
    /// 上一帧放大镜卡片占据的矩形（含描边余量）
    magnifier_rect: Option<Rect>,
    /// 上一帧状态提示框占据的矩形
    status_rect: Option<Rect>,
    magnifier_signature: MagnifierSignature,
}

mod support;

#[cfg(test)]
pub use support::create_dimmed_pixmap_fast;
use support::{create_base_pixmap, magnifier_signature};

/// 截图全屏窗口呈现器：管理帧缓冲区与 ARGB8888 共享内存表面呈现。
pub struct SnipperPresenter {
    surface: PasterSurface,
    base_bg: Pixmap,
    render_pixmap: Pixmap,
    /// 窗口尺寸与原始抓屏图不一致时保存的显示用底图副本；尺寸一致时为 `None` 以避免冗余内存。
    display_bg: Option<RgbaImage>,
    /// 是否对背景施加截图暗化蒙层（取色器模式为 false）。
    dimmed: bool,
    /// 上一帧光标覆盖层快照；为空表示下一帧必须全量重绘
    overlay: Option<OverlaySnapshot>,
}

/// 截图呈现器初始化参数。
pub struct SnipperPresenterInit<'a> {
    pub window: Arc<Window>,
    pub width: u32,
    pub height: u32,
    pub bg_image: &'a RgbaImage,
    pub dimmed: bool,
}

impl SnipperPresenter {
    /// 初始化截图呈现器与底层共享帧缓冲表面。
    ///
    /// `dimmed` 为 true 时预计算暗化蒙层用于常规截图；取色器传入 false，
    /// 直接使用原始屏幕图作为底图，避免颜色被遮罩改变视觉观感。
    ///
    /// # Errors
    ///
    /// 像素缓冲分配、表面调整或呈现失败时返回 [`UiError`]。
    pub fn try_new(init: SnipperPresenterInit<'_>) -> Result<Self, UiError> {
        let SnipperPresenterInit {
            window,
            width,
            height,
            bg_image,
            dimmed,
        } = init;
        let mut surface = PasterSurface::new(window)?;
        surface.resize(width, height)?;
        let base_bg = create_base_pixmap(bg_image, width, height, dimmed)?;
        // 映射窗口前先预刷背景底图，避免出现瞬间白屏或未初始化内容；
        // 预刷只是过渡画面，失败时由随后的首次正式渲染兜底，故仅记录调试日志。
        if let Err(error) = surface.present(&base_bg) {
            tracing::debug!("预刷截图背景底图失败，等待首次正式渲染覆盖: {error}");
        }
        let render_pixmap =
            Pixmap::new(width, height).ok_or(UiError::PixmapAlloc { width, height })?;
        Ok(Self {
            surface,
            base_bg,
            render_pixmap,
            display_bg: None,
            dimmed,
            overlay: None,
        })
    }

    /// 窗口尺寸变化时重建表面、显示底图与提交缓冲，同时保持原始抓屏图无损不变。
    ///
    /// winit 全屏窗口在显示器分辨率或混合 DPI 缩放变化时会收到 `Resized`。若直接
    /// 覆盖原始 `bg_image`，最终复制、保存与贴图导出会永久退化为模糊的缩放图。
    /// 此处仅维护用于屏幕显示的 `display_bg` 与 `base_bg`，清空增量快照并强制全量重绘。
    ///
    /// # Errors
    ///
    /// 像素缓冲分配、表面调整或呈现失败时返回 [`UiError`]。
    pub fn resize(&mut self, width: u32, height: u32, bg_image: &RgbaImage) -> Result<(), UiError> {
        let w = NonZeroU32::new(width).ok_or_else(|| UiError::Softbuffer {
            message: "窗口宽度变为零".to_string(),
        })?;
        let h = NonZeroU32::new(height).ok_or_else(|| UiError::Softbuffer {
            message: "窗口高度变为零".to_string(),
        })?;
        if self.render_pixmap.width() == width && self.render_pixmap.height() == height {
            return Ok(());
        }

        self.surface.resize(w.get(), h.get())?;

        if width == bg_image.width() && height == bg_image.height() {
            self.display_bg = None;
            self.base_bg = create_base_pixmap(bg_image, width, height, self.dimmed)?;
        } else {
            self.display_bg = Some(build_display_bg(bg_image, width, height));
            self.base_bg = scale_pixmap_to(&self.base_bg, width, height)
                .ok_or(UiError::PixmapAlloc { width, height })?;
        }
        self.render_pixmap =
            Pixmap::new(width, height).ok_or(UiError::PixmapAlloc { width, height })?;
        self.overlay = None;
        Ok(())
    }

    /// 执行全屏离屏光栅化并将成果绘制呈现至物理屏幕表面。
    ///
    /// 空闲态（未选区）下光标移动只改动放大镜、悬停边框与状态提示，
    /// 因此走局部脏区增量路径；选区、标注、工具栏等任何结构变化都回退到全量重绘。
    ///
    /// # Errors
    ///
    /// 像素缓冲分配、表面调整或呈现失败时返回 [`UiError`]。
    pub fn render_and_present(
        &mut self,
        state: &mut SnipperState,
        bg_image: &RgbaImage,
    ) -> Result<(), UiError> {
        let render_bg = self.display_bg.as_ref().unwrap_or(bg_image);
        if self.can_incremental(state) {
            let mut prev = self.overlay.take();
            if let Some(previous) = prev.as_ref() {
                restore_previous_overlay(
                    &mut self.render_pixmap,
                    &self.base_bg,
                    previous,
                    render_bg,
                );
            }
            {
                let canvas = Self::build_canvas(&self.base_bg, state, render_bg);
                let mut pixmap_mut = self.render_pixmap.as_mut();
                canvas.render_idle_overlay(&mut pixmap_mut, false);
                canvas.render_status_message(&mut pixmap_mut);
            }
            let (width, height) = (self.render_pixmap.width(), self.render_pixmap.height());
            prev = Some(self.next_overlay_snapshot(state, width, height));
            self.overlay = prev;
        } else {
            let mut canvas = Self::build_canvas(&self.base_bg, state, render_bg);
            {
                let mut pixmap_mut = self.render_pixmap.as_mut();
                canvas.render(&mut pixmap_mut);
            }
            self.overlay = Self::capture_overlay(state, &self.render_pixmap);
        }

        let _ = self.surface.present(&self.render_pixmap)?;
        Ok(())
    }

    /// 返回透明表面延迟提交后的下一次重试时刻。
    pub(crate) fn present_retry_deadline(&self) -> Option<std::time::Instant> {
        self.surface.present_retry_deadline()
    }

    /// 判断本帧能否复用上一帧画面，只重绘光标覆盖层。
    fn can_incremental(&self, state: &SnipperState) -> bool {
        let Some(prev) = &self.overlay else {
            return false;
        };
        matches!(state.viewport.selection, SelectionState::Idle)
            && state.editor.annotation.active_text_input.is_none()
            && prev.hovered_window == state.viewport.hovered_window
            && prev.magnifier_signature == magnifier_signature(&state.viewport.magnifier)
    }

    /// 计算本帧覆盖层快照，供下一帧增量恢复。
    fn next_overlay_snapshot(
        &self,
        state: &SnipperState,
        width: u32,
        height: u32,
    ) -> OverlaySnapshot {
        let (cx, cy) = (
            state.viewport.cursor_pos.0 as i32,
            state.viewport.cursor_pos.1 as i32,
        );
        let magnifier_rect = if state.viewport.cursor_ready {
            state.viewport.magnifier.card_bounds(MagnifierViewport {
                cursor_x: cx,
                cursor_y: cy,
                width,
                height,
            })
        } else {
            None
        };
        let status_rect = SnipperCanvas::status_message_bounds(
            state.session.status_message.as_deref(),
            width,
            state.editor.annotation.toolbar.ui_scale,
        );
        OverlaySnapshot {
            hovered_window: state.viewport.hovered_window,
            magnifier_rect,
            status_rect,
            magnifier_signature: magnifier_signature(&state.viewport.magnifier),
        }
    }

    /// 基于当前状态构建画布渲染上下文
    fn build_canvas<'a>(
        base_bg: &'a Pixmap,
        state: &'a mut SnipperState,
        bg_image: &'a RgbaImage,
    ) -> SnipperCanvas<'a> {
        let pending_stroke = state
            .editor
            .annotation
            .toolbar
            .active_tool
            .as_ref()
            .and_then(|tool| {
                if !state.editor.annotation.stroke.is_empty() {
                    Some((
                        tool,
                        state.editor.annotation.stroke.points.as_slice(),
                        state.editor.annotations.next_badge_number(),
                    ))
                } else {
                    None
                }
            });

        let selected = selected_annotation_view(state);

        SnipperCanvas {
            base_bg,
            original_rgba: bg_image,
            selection: &state.viewport.selection,
            cursor_pos: state.viewport.cursor_pos,
            cursor_ready: state.viewport.cursor_ready,
            hovered_window: state.viewport.hovered_window,
            magnifier: &state.viewport.magnifier,
            toolbar: Some(&state.editor.annotation.toolbar),
            annotations: Some(&state.editor.annotations),
            ui_scale: state.editor.annotation.toolbar.ui_scale,
            accent_color: state.session.config.interface.accent_color.to_rgb(),
            pending_stroke,
            active_text_input: state.editor.annotation.active_text_input.as_ref(),
            status_message: state.session.status_message.as_deref(),
            selected_annotation: selected,
            redaction_preview: state.ocr.redaction_preview.as_ref(),
            qr_codes: state.ocr.qr_result.as_deref(),
            ocr_menu: state.ocr.menu.as_ref(),
            ocr_editor: state.ocr.editor.as_ref(),
        }
    }

    /// 按当前状态记录光标覆盖层快照；非空闲态返回 None，强制下一帧全量重绘。
    fn capture_overlay(state: &SnipperState, pixmap: &Pixmap) -> Option<OverlaySnapshot> {
        if !matches!(state.viewport.selection, SelectionState::Idle) {
            return None;
        }
        let (width, height) = (pixmap.width(), pixmap.height());
        let (cx, cy) = (
            state.viewport.cursor_pos.0 as i32,
            state.viewport.cursor_pos.1 as i32,
        );

        Some(OverlaySnapshot {
            hovered_window: state.viewport.hovered_window,
            magnifier_rect: if state.viewport.cursor_ready {
                state.viewport.magnifier.card_bounds(MagnifierViewport {
                    cursor_x: cx,
                    cursor_y: cy,
                    width,
                    height,
                })
            } else {
                None
            },
            status_rect: SnipperCanvas::status_message_bounds(
                state.session.status_message.as_deref(),
                width,
                state.editor.annotation.toolbar.ui_scale,
            ),
            magnifier_signature: magnifier_signature(&state.viewport.magnifier),
        })
    }
}

/// 抹除上一帧覆盖层；悬停窗口内的像素使用显示用底图恢复。
fn restore_previous_overlay(
    render_pixmap: &mut Pixmap,
    base_bg: &Pixmap,
    previous: &OverlaySnapshot,
    bg_image: &RgbaImage,
) {
    if let Some(rect) = previous.magnifier_rect {
        restore_covered_region(
            render_pixmap,
            base_bg,
            &rect,
            previous.hovered_window,
            bg_image,
        );
    }
    if let Some(rect) = previous.status_rect {
        restore_covered_region(
            render_pixmap,
            base_bg,
            &rect,
            previous.hovered_window,
            bg_image,
        );
    }
}

/// 用底图恢复指定覆盖区域：悬停窗口内使用原始屏幕像素，其余使用预计算底图。
fn restore_covered_region(
    render_pixmap: &mut Pixmap,
    base_bg: &Pixmap,
    rect: &Rect,
    hovered: Option<Rect>,
    bg_image: &RgbaImage,
) {
    let width = render_pixmap.width();
    let height = render_pixmap.height();
    let Some((px, py, pw, ph)) = covering_pixel_bounds(rect, width, height) else {
        return;
    };
    let hover_bounds = hovered.and_then(|r| covering_pixel_bounds(&r, width, height));

    let stride = width as usize * 4;
    let base = base_bg.data();
    let original = bg_image.as_raw();
    let dest = render_pixmap.data_mut();

    for row in 0..ph as usize {
        let y = py as usize + row;
        let start = y * stride + px as usize * 4;
        let len = pw as usize * 4;

        if let (Some(dest_row), Some(base_row)) = (
            dest.get_mut(start..start + len),
            base.get(start..start + len),
        ) {
            dest_row.copy_from_slice(base_row);
        }

        let Some((hx, hy, hw, hh)) = hover_bounds else {
            continue;
        };
        if y < hy as usize || y >= (hy + hh) as usize {
            continue;
        }
        let left = px.max(hx) as usize;
        let right = (px + pw).min(hx + hw) as usize;
        if right <= left {
            continue;
        }
        let offset = y * stride + left * 4;
        let bytes = (right - left) * 4;
        if let (Some(dest_slice), Some(original_slice)) = (
            dest.get_mut(offset..offset + bytes),
            original.get(offset..offset + bytes),
        ) {
            dest_slice.copy_from_slice(original_slice);
        }
    }
}

/// 根据无损原图生成仅用于覆盖层显示的缩放或裁剪副本。
fn build_display_bg(bg_image: &RgbaImage, width: u32, height: u32) -> RgbaImage {
    if (width as i32 - bg_image.width() as i32).abs() <= 64
        && (height as i32 - bg_image.height() as i32).abs() <= 64
    {
        tracing::warn!(
            "截图覆盖层尺寸发生轻微变化（{}x{} -> {}x{}），显示缓冲按 1:1 物理像素裁剪对齐，导出仍保留原图",
            bg_image.width(),
            bg_image.height(),
            width,
            height
        );
        let mut adjusted = RgbaImage::new(width, height);
        let copy_w = bg_image.width().min(width);
        let copy_h = bg_image.height().min(height);
        for y in 0..copy_h {
            for x in 0..copy_w {
                adjusted.put_pixel(x, y, *bg_image.get_pixel(x, y));
            }
        }
        adjusted
    } else {
        tracing::warn!(
            "截图覆盖层尺寸与抓屏分辨率不一致（{}x{} -> {}x{}），显示缓冲使用 CatmullRom 重采样，导出仍保留无损原图",
            bg_image.width(),
            bg_image.height(),
            width,
            height
        );
        image::imageops::resize(
            bg_image,
            width,
            height,
            image::imageops::FilterType::CatmullRom,
        )
    }
}

#[cfg(test)]
mod tests;

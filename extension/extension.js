import { Extension } from 'resource:///org/gnome/shell/extensions/extension.js';
import Gio from 'gi://Gio';
import Shell from 'gi://Shell';
import Meta from 'gi://Meta';
import GLib from 'gi://GLib';
import Clutter from 'gi://Clutter';

// 定义 D-Bus 接口：
//   1. PlaceWindowByTitle —— Wayland 禁止客户端自行摆放或提级窗口，贴图窗口的绝对定位与
//      置顶必须由拥有特权的 Mutter 扩展代为执行。
//   2. CaptureFullscreen   —— 用合成器内部对象直接把整屏写进给定文件流，无快门白闪。
//      CaptureFullscreenWithCursor 为同一能力的显式指针开关版本。
//   3. ListWindows         —— 枚举 Mutter 当前所有可见窗口几何，为快速吸附提供依据。
//   4. SimulateScroll / SimulateScroll2D / SimulateScrollAt —— 通过 Clutter 虚拟指针向目标窗口注入滚轮事件。
const IFACE_XML = `
<node>
  <interface name="org.gnome.Shell.Extensions.Snapin">
    <method name="PlaceWindowByTitle">
      <arg type="s" direction="in" name="authToken"/>
      <arg type="s" direction="in" name="windowTitle"/>
      <arg type="i" direction="in" name="x"/>
      <arg type="i" direction="in" name="y"/>
      <arg type="b" direction="out" name="placed"/>
    </method>
    <method name="CaptureFullscreen">
      <arg type="s" direction="in" name="authToken"/>
      <arg type="s" direction="in" name="targetPath"/>
      <arg type="b" direction="out" name="success"/>
    </method>
    <method name="CaptureFullscreenWithCursor">
      <arg type="s" direction="in" name="authToken"/>
      <arg type="s" direction="in" name="targetPath"/>
      <arg type="b" direction="in" name="includeCursor"/>
      <arg type="b" direction="out" name="success"/>
    </method>
    <method name="CaptureFullscreenExcludingTitle">
      <arg type="s" direction="in" name="authToken"/>
      <arg type="s" direction="in" name="targetPath"/>
      <arg type="s" direction="in" name="excludeTitle"/>
      <arg type="b" direction="in" name="includeCursor"/>
      <arg type="b" direction="out" name="success"/>
    </method>
    <method name="CaptureAreaExcludingTitle">
      <arg type="s" direction="in" name="authToken"/>
      <arg type="s" direction="in" name="targetPath"/>
      <arg type="s" direction="in" name="excludeTitle"/>
      <arg type="i" direction="in" name="x"/>
      <arg type="i" direction="in" name="y"/>
      <arg type="i" direction="in" name="width"/>
      <arg type="i" direction="in" name="height"/>
      <arg type="b" direction="in" name="includeCursor"/>
      <arg type="s" direction="out" name="resultOrigin"/>
    </method>
    <method name="StartRecordingStream">
      <arg type="s" direction="in" name="authToken"/>
      <arg type="i" direction="in" name="x"/>
      <arg type="i" direction="in" name="y"/>
      <arg type="i" direction="in" name="width"/>
      <arg type="i" direction="in" name="height"/>
      <arg type="b" direction="in" name="includeCursor"/>
      <arg type="u" direction="out" name="nodeId"/>
    </method>
    <method name="StopRecordingStream">
      <arg type="s" direction="in" name="authToken"/>
      <arg type="b" direction="out" name="success"/>
    </method>
    <method name="ListWindows">
      <arg type="s" direction="in" name="authToken"/>
      <arg type="s" direction="out" name="windowsJson"/>
    </method>
    <method name="SimulateScroll">
      <arg type="s" direction="in" name="authToken"/>
      <arg type="d" direction="in" name="deltaY"/>
      <arg type="b" direction="out" name="success"/>
    </method>
    <method name="SimulateScroll2D">
      <arg type="s" direction="in" name="authToken"/>
      <arg type="d" direction="in" name="deltaX"/>
      <arg type="d" direction="in" name="deltaY"/>
      <arg type="b" direction="out" name="success"/>
    </method>
    <method name="SimulateScrollAt">
      <arg type="s" direction="in" name="authToken"/>
      <arg type="d" direction="in" name="deltaX"/>
      <arg type="d" direction="in" name="deltaY"/>
      <arg type="b" direction="in" name="hasAnchor"/>
      <arg type="d" direction="in" name="anchorX"/>
      <arg type="d" direction="in" name="anchorY"/>
      <arg type="b" direction="out" name="success"/>
    </method>
  </interface>
</node>`;

// 延迟放置请求的最长有效期：贴图标题含唯一 ID 不会复用，超时仅用于兜底回收异常未映射的请求
const PLACEMENT_TTL_US = 5 * 1000 * 1000;

// 窗口映射完成前 Mutter 会静默丢弃 move_frame，故在首次放置后按这些延迟（毫秒）重放。
// 取值覆盖 Wayland 客户端提交首帧的常见耗时，过短会放空，过长会与用户拖动产生明显争抢。
const PLACEMENT_REPLAY_DELAYS_MS = [60, 180];
const AUTH_TOKEN_FILE = 'extension.token';
// 单格标准滚轮换算为 Clutter 连续滚动的逻辑像素系数，用于保留自适应小数步长精度
const CONTINUOUS_SCROLL_PIXELS_PER_STEP = 48.0;

export default class SnapinHelperExtension extends Extension {
    enable() {
        this._authToken = this._loadOrCreateAuthToken();
        this._virtualPointer = null;
        // 1. 导出 Mutter 特权窗口操作与原生截屏 D-Bus 服务
        this._dbusImpl = Gio.DBusExportedObject.wrapJSObject(IFACE_XML, this);
        this._dbusImpl.export(
            Gio.DBus.session,
            '/org/gnome/Shell/Extensions/Snapin'
        );

        // 尚未映射窗口的放置请求登记表，键为窗口标题
        this._pendingPlacements = new Map();
        // 已连接的窗口标题监听器，disable 时统一断开，防止扩展重载后闭包泄漏
        this._titleWatchers = new Set();
        this._recordingRemoteDesktopPath = null;
        this._recordingScreenCastPath = null;
        this._recordingStreamPath = null;
        this._recordingSignalId = 0;
        this._scrollRemainderX = 0;
        this._scrollRemainderY = 0;

        // 2. 监听全局窗口创建事件：贴图窗口一诞生立即强制置顶，并设为 UTILITY 类型从 Dock 隐藏；
        //    截图覆盖层一诞生同样强制置顶，防止长截图向下方窗口聚焦注入滚轮时被覆盖。
        this._windowCreatedId = global.display.connect('window-created', (_display, metaWin) => {
            this._applyWindowAttributes(metaWin);
            if (!metaWin) return;
            // 部分窗口在 map 之后才写入标题，补挂一次性监听确保属性最终生效
            const watcher = { window: metaWin, id: 0 };
            watcher.id = metaWin.connect('notify::title', () => {
                this._applyWindowAttributes(metaWin);
                metaWin.disconnect(watcher.id);
                this._titleWatchers.delete(watcher);
            });
            this._titleWatchers.add(watcher);
        });
    }

    disable() {
        this._closeRecordingStream();
        if (this._windowCreatedId) {
            global.display.disconnect(this._windowCreatedId);
            this._windowCreatedId = null;
        }

        for (let watcher of this._titleWatchers) {
            watcher.window.disconnect(watcher.id);
        }
        this._titleWatchers.clear();

        this._pendingPlacements = new Map();
        this._virtualPointer = null;
        this._scrollRemainderX = 0;
        this._scrollRemainderY = 0;

        if (this._dbusImpl) {
            this._dbusImpl.unexport();
            this._dbusImpl = null;
        }
        this._authToken = null;
    }

    /**
     * 获取可注入滚轮事件的 Clutter 虚拟指针。
     *
     * 仅 GNOME Shell 扩展进程拥有合成器输入权限。缓存设备可避免每次滚轮都重新创建设备，
     * 同时让虚拟事件与真实输入走同一条 Wayland 分发链路。
     * @returns {Clutter.VirtualInputDevice|null}
     */
    _getVirtualPointer() {
        if (this._virtualPointer)
            return this._virtualPointer;
        try {
            const seat = global.stage.context.get_backend().get_default_seat();
            this._virtualPointer = seat.create_virtual_device(
                Clutter.InputDeviceType.POINTER_DEVICE
            );
            return this._virtualPointer;
        } catch (e) {
            console.error('Snapin 创建 Clutter 虚拟指针失败:', e);
            return null;
        }
    }

    /**
     * 将键盘与滚轮焦点转移到指针下方的普通窗口。
     *
     * 长截图抓屏前 Snapin 覆盖层会隐藏，但 Wayland 不保证焦点立即回退到下方的
     * 目标应用；若虚拟滚轮仍发往隐藏的覆盖层，页面就不会滚动。这里按 Mutter 的
     * 窗口堆叠顺序从顶层向下查找指针命中的非 Snapin 窗口并显式聚焦。
     * @returns {boolean} 是否找到并尝试聚焦目标窗口
     */
    /**
     * 定位并聚焦目标坐标（或回退到当前鼠标指针）命中的最顶层非 Snapin 应用窗口。
     *
     * 长截图录制时用户可能把光标停在选区外控制栏（或触发自动滚动），仅按指针位置
     * 聚焦会误将焦点激活到控制栏下方标题栏甚至空白桌面；这里优先按选区物理锚点
     * 换算出的 stage 坐标命中目标应用窗口，未命中或未传锚点时再回退指针坐标。
     * @param {number|null} anchorPhysX 可选物理聚焦点 X
     * @param {number|null} anchorPhysY 可选物理聚焦点 Y
     * @returns {boolean} 是否找到并尝试聚焦目标窗口
     */
    _focusWindowAtPointer(anchorPhysX = null, anchorPhysY = null) {
        try {
            const candidatePoints = [];
            if (Number.isFinite(anchorPhysX) && Number.isFinite(anchorPhysY)) {
                const stage = this._physicalAreaToStage(anchorPhysX, anchorPhysY, 2, 2);
                candidatePoints.push([stage.x, stage.y]);
            }
            const [pointerX, pointerY] = global.get_pointer();
            candidatePoints.push([pointerX, pointerY]);

            const workspace = global.workspace_manager.get_active_workspace();
            const actors = global.get_window_actors();
            for (const [targetX, targetY] of candidatePoints) {
                for (let index = actors.length - 1; index >= 0; index--) {
                    const win = actors[index].get_meta_window();
                    if (!win || win.minimized) continue;
                    if (!win.located_on_workspace(workspace) && !win.is_on_all_workspaces()) continue;
                    const title = win.get_title() || '';
                    const wmClass = (win.get_wm_class() || '').toLowerCase();
                    if (title === 'Snapin' || wmClass.includes('snapin')) continue;
                    const rect = win.get_frame_rect();
                    if (targetX < rect.x || targetX >= rect.x + rect.width
                        || targetY < rect.y || targetY >= rect.y + rect.height) {
                        continue;
                    }
                    // 在激活下方目标窗口前后均确保截图覆盖层处于置顶层最顶端，
                    // 即使目标窗口自身也是 Always On Top 也不被其遮挡。
                    this._ensureOverlayWindowsAbove(actors);
                    if (typeof global.display.focus_window === 'function') {
                        global.display.focus_window(win);
                    } else {
                        win.activate(global.get_current_time());
                    }
                    this._ensureOverlayWindowsAbove(actors);
                    return true;
                }
            }
        } catch (e) {
            console.debug('Snapin 聚焦滚轮目标窗口失败:', e.message);
        }
        return false;
    }

    /**
     * 读取或生成扩展能力令牌。
     *
     * 令牌位于 0700 运行时目录且文件权限为 0600，宿主沙箱内的普通应用无法读取，
     * 因而不能借会话总线调用截屏、窗口枚举或贴图定位等特权能力。
     * @returns {string} 36 字符 UUID 能力令牌
     */
    _loadOrCreateAuthToken() {
        const runtimeDir = GLib.build_filenamev([GLib.get_user_runtime_dir(), 'snapin']);
        if (GLib.mkdir_with_parents(runtimeDir, 0o700) !== 0) {
            throw new Error('无法创建 Snapin 私有运行时目录');
        }
        const path = GLib.build_filenamev([runtimeDir, AUTH_TOKEN_FILE]);
        const file = Gio.File.new_for_path(path);
        try {
            const [ok, contents] = file.load_contents(null);
            if (ok) {
                const existing = new TextDecoder().decode(contents).trim();
                if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(existing)) {
                    return existing;
                }
            }
        } catch (e) {
            // 文件不存在或不可读时生成新令牌
        }

        const token = GLib.uuid_string_random();
        if (!GLib.file_set_contents(path, token)) {
            throw new Error('无法写入 Snapin 扩展能力令牌');
        }
        try {
            file.set_attribute_uint32(
                'unix::mode',
                0o600,
                Gio.FileQueryInfoFlags.NONE,
                null
            );
        } catch (e) {
            console.error('收紧 Snapin 扩展能力令牌权限失败:', e);
        }
        return token;
    }

    /** 校验调用方持有的能力令牌。 */
    _isAuthorized(authToken) {
        return typeof authToken === 'string'
            && typeof this._authToken === 'string'
            && authToken.length === this._authToken.length
            && authToken === this._authToken;
    }

    /** 截屏输出必须位于 Snapin 私有运行时目录，防止特权接口改写任意宿主文件。 */
    _isAllowedCapturePath(targetPath) {
        if (typeof targetPath !== 'string' || !targetPath) return false;
        const runtimeDir = GLib.build_filenamev([GLib.get_user_runtime_dir(), 'snapin']);
        const prefix = runtimeDir.endsWith('/') ? runtimeDir : runtimeDir + '/';
        const normalized = GLib.canonicalize_filename(targetPath, null);
        const basename = GLib.path_get_basename(normalized);
        return normalized.startsWith(prefix)
            && basename.startsWith('screen_')
            && basename.endsWith('.png');
    }

    /**
     * 判断窗口是否为 Snapin 贴图窗口。
     * @param {Meta.Window} metaWin 目标窗口
     * @returns {boolean} 是否为受管贴图窗口
     */
    _isPasterWindow(metaWin) {
        let title = metaWin.get_title();
        let wmClass = metaWin.get_wm_class ? metaWin.get_wm_class() : '';
        if (wmClass === 'snapin-pin') return true;
        return !!title && (title.startsWith('pin_') || title.startsWith('clip_'));
    }

    /**
     * 判断窗口是否为 Snapin 截图交互覆盖层窗口。
     * @param {Meta.Window} metaWin 目标窗口
     * @returns {boolean} 是否为截图覆盖层
     */
    _isOverlayWindow(metaWin) {
        if (!metaWin || this._isPasterWindow(metaWin)) return false;
        const title = metaWin.get_title() || '';
        const wmClass = (metaWin.get_wm_class ? metaWin.get_wm_class() : '') || '';
        return title === 'Snapin' || wmClass.toLowerCase() === 'snapin';
    }

    /** 确保所有未最小化的截图覆盖层窗口处于 Mutter 置顶层且压在同层其他置顶窗口之上。 */
    _ensureOverlayWindowsAbove(actors = global.get_window_actors()) {
        for (const actor of actors) {
            const metaWin = actor.get_meta_window();
            if (metaWin && !metaWin.minimized && this._isOverlayWindow(metaWin)) {
                if (!metaWin.is_above || !metaWin.is_above()) {
                    metaWin.make_above();
                }
                if (typeof metaWin.raise === 'function') {
                    metaWin.raise();
                }
            }
        }
    }

    /** 统一处理贴图窗口与截图覆盖层的创建期合成器属性。 */
    _applyWindowAttributes(metaWin) {
        if (!metaWin) return;
        if (this._isOverlayWindow(metaWin)) {
            metaWin.make_above();
            if (typeof metaWin.raise === 'function') {
                metaWin.raise();
            }
            return;
        }
        this._applyPinAttributes(metaWin);
        // 若当前存在活跃截图覆盖层，确保新置顶的贴图窗口不会反压过覆盖层
        this._ensureOverlayWindowsAbove();
    }

    /**
     * 按物理像素坐标移动窗口。Mutter 的 move_frame 接受逻辑坐标，故需按窗口缩放比换算。
     * @param {Meta.Window} metaWin 目标窗口
     * @param {number} x 物理像素 X 坐标
     * @param {number} y 物理像素 Y 坐标
     */
    _moveWindowByPhysical(metaWin, x, y) {
        let scale = this._windowScale(metaWin);
        this._replayMove(metaWin, Math.round(x / scale), Math.round(y / scale));
    }

    /**
     * 按逻辑坐标移动窗口，并在窗口完成映射后重放同一落点。
     *
     * 设计原理：window-created 触发时 Wayland 客户端往往尚未提交首帧，此时调用
     * move_frame 会被 Mutter 静默丢弃（实测窗口停留在合成器默认位置）；只依赖
     * notify::title 也不行，因为标题通常早于创建信号写入，补挂监听不会再触发。
     * 因此在首次尝试后按固定延迟重放已解析好的绝对坐标。
     *
     * 重放复用同一坐标而不重新采样鼠标位置，避免多次取值造成窗口漂移；重放次数固定，
     * 不做无限重试，以免窗口销毁后残留定时器或与用户拖动长期争抢位置。
     * @param {Meta.Window} metaWin 目标窗口
     * @param {number} x 逻辑坐标 X
     * @param {number} y 逻辑坐标 Y
     */
    _replayMove(metaWin, x, y) {
        if (typeof metaWin.move_frame !== 'function') return;

        const move = () => {
            try {
                metaWin.move_frame(true, x, y);
            } catch (e) {
                console.error('Snapin 贴图窗口定位失败:', e);
            }
        };

        move();
        for (const delay of PLACEMENT_REPLAY_DELAYS_MS) {
            GLib.timeout_add(GLib.PRIORITY_DEFAULT, delay, () => {
                move();
                return GLib.SOURCE_REMOVE;
            });
        }
    }

    /**
     * 取窗口所在显示器的实际缩放倍率（优先小数倍率）。
     *
     * get_scale_factor() 只返回整数倍率，在 166%/125% 这类分数缩放下会得到 1，
     * 若据此把物理像素当逻辑坐标使用，落点会被整体放大（实测 166% 下偏移 1.667 倍）。
     * @param {Meta.Window} metaWin 目标窗口
     * @returns {number} 缩放倍率，恒大于 0
     */
    _windowScale(metaWin) {
        // 1. 首选显示器的小数缩放比（GNOME 3.36+）
        try {
            let fractional = global.display.get_monitor_scale(metaWin.get_monitor());
            if (fractional && fractional > 0) {
                return fractional;
            }
        } catch (e) {
            // 旧版本没有该接口，继续用后面的兜底
        }

        // 2. 用窗口自身的物理缓冲区与逻辑帧矩形之比反推真实倍率，不依赖任何版本接口
        try {
            let frame = metaWin.get_frame_rect();
            let buffer = metaWin.get_buffer_rect();
            if (frame.width > 0 && buffer.width > 0) {
                return buffer.width / frame.width;
            }
        } catch (e) {
            // 继续兜底
        }

        // 3. 最后退回整数倍率：分数缩放下会得到 1，仅保证不崩溃
        if (typeof metaWin.get_scale_factor === 'function') {
            return metaWin.get_scale_factor() || 1;
        }
        return 1;
    }

    /**
     * 为贴图窗口应用置顶、Dock 隐藏与最终定位。
     *
     * 定位策略：优先消费客户端经 D-Bus 提交的精确坐标请求（截图选区原地贴图、命令行指定位置）；
     * 无请求时才回退为就近对齐鼠标光标，避免 Mutter 把窗口丢到屏幕角落。
     * @param {Meta.Window} metaWin 目标窗口
     */
    _applyPinAttributes(metaWin) {
        if (!metaWin || !this._isPasterWindow(metaWin)) return;

        metaWin.make_above();
        if (Meta.WindowType && typeof metaWin.set_type === 'function') {
            metaWin.set_type(Meta.WindowType.UTILITY);
        }

        if (metaWin._snapinPlaced) return;
        metaWin._snapinPlaced = true;

        let title = metaWin.get_title();
        let pending = title && this._pendingPlacements.has(title)
            ? this._pendingPlacements.get(title)
            : null;
        if (pending) {
            this._pendingPlacements.delete(title);
            this._moveWindowByPhysical(metaWin, pending.x, pending.y);
            return;
        }

        let [mouseX, mouseY] = global.get_pointer();
        let rect = metaWin.get_frame_rect();
        let scale = this._windowScale(metaWin);
        let targetX = Math.max(10, mouseX - Math.floor(rect.width / scale / 2));
        let targetY = Math.max(30, mouseY - Math.floor(rect.height / scale / 2));
        this._replayMove(metaWin, targetX, targetY);
    }

    /**
     * 在 Mutter 窗口树中按标题查找贴图窗口。
     * @param {string} windowTitle 贴图窗口标题
     * @returns {Meta.Window|null} 命中的窗口
     */
    _findPasterWindow(windowTitle) {
        for (let actor of global.get_window_actors()) {
            let metaWin = actor.get_meta_window();
            if (metaWin && metaWin.get_title() === windowTitle) {
                return metaWin;
            }
        }
        return null;
    }

    /** 回收超过有效期的延迟放置请求，防止异常未映射的标题无限堆积 */
    _prunePlacements() {
        let now = GLib.get_monotonic_time();
        for (let [title, placement] of this._pendingPlacements) {
            if (now - placement.at > PLACEMENT_TTL_US) {
                this._pendingPlacements.delete(title);
            }
        }
    }

    /**
     * 请求扩展将指定贴图窗口置顶并精确放置到给定物理像素坐标。
     *
     * 窗口可能尚未完成映射（事件循环与 D-Bus 调用存在竞态），此时登记为延迟请求，
     * 待 window-created 触发时立即生效，从而保证坐标语义不因时序而丢失。
     * @param {string} windowTitle 贴图窗口标题
     * @param {number} x 物理像素 X 坐标
     * @param {number} y 物理像素 Y 坐标
     * @returns {boolean} 是否已立即命中并完成放置
     */
    PlaceWindowByTitle(authToken, windowTitle, x, y) {
        if (!this._isAuthorized(authToken) || !windowTitle) {
            return false;
        }

        let metaWin = this._findPasterWindow(windowTitle);
        if (metaWin) {
            if (!this._isPasterWindow(metaWin)) {
                return false;
            }
            metaWin.make_above();
            if (Meta.WindowType && typeof metaWin.set_type === 'function') {
                metaWin.set_type(Meta.WindowType.UTILITY);
            }
            metaWin._snapinPlaced = true;
            this._moveWindowByPhysical(metaWin, x, y);
            return true;
        }

        this._prunePlacements();
        this._pendingPlacements.set(windowTitle, {
            x,
            y,
            at: GLib.get_monotonic_time(),
        });
        return false;
    }

    /**
     * 调用 Mutter 内部原生 Shell.Screenshot 实现零延迟、无快门白闪的全屏截屏。
     *
     * 结果直接写入调用方指定的文件流，像素不跨 GJS 边界传递，因此不存在
     * read_pixels 那类数组编解码断言风险。
     * @param {string} targetPath 存储目标 PNG 路径
     * @returns {boolean} 是否捕获成功
     */
    async CaptureFullscreen(authToken, targetPath) {
        if (!this._isAuthorized(authToken) || !this._isAllowedCapturePath(targetPath)) {
            return false;
        }
        try {
            let screenshot = new Shell.Screenshot();
            let file = Gio.File.new_for_path(targetPath);
            let stream = file.replace(null, false, Gio.FileCreateFlags.REPLACE_DESTINATION, null);
            await screenshot.screenshot(false, stream);
            stream.close(null);
            return true;
        } catch (e) {
            console.error('Snapin 原生截屏失败:', e);
            return false;
        }
    }

    /**
     * 截取全屏并显式控制是否包含鼠标指针。
     * @param {string} targetPath 存储目标 PNG 路径
     * @param {boolean} includeCursor 是否包含鼠标指针
     * @returns {boolean} 是否捕获成功
     */
    async CaptureFullscreenWithCursor(authToken, targetPath, includeCursor) {
        if (!this._isAuthorized(authToken) || !this._isAllowedCapturePath(targetPath)) {
            return false;
        }
        try {
            let screenshot = new Shell.Screenshot();
            let file = Gio.File.new_for_path(targetPath);
            let stream = file.replace(null, false, Gio.FileCreateFlags.REPLACE_DESTINATION, null);
            await screenshot.screenshot(Boolean(includeCursor), stream);
            stream.close(null);
            return true;
        } catch (e) {
            console.error('Snapin 原生截屏（含指针选项）失败:', e);
            return false;
        }
    }

    /**
     * 按指定方向与步数向虚拟指针发送离散滚轮事件（带小数余数累积以保留微调平均步长）。
     * @param {Clutter.VirtualInputDevice} device 虚拟指针设备
     * @param {Clutter.ScrollDirection} direction 滚轮方向
     * @param {number} delta 对应轴的滚动增量
     * @param {'x'|'y'} axis 滚动轴标识
     */
    _emitDiscreteScrollSteps(device, direction, delta, axis) {
        const key = axis === 'x' ? '_scrollRemainderX' : '_scrollRemainderY';
        const prevRem = this[key] || 0;
        const total = delta + prevRem;
        let steps = Math.trunc(Math.abs(total));
        if (steps === 0 && prevRem === 0 && Math.abs(delta) > 0) {
            steps = 1;
            this[key] = total - Math.sign(delta);
        } else {
            this[key] = total - Math.sign(total) * steps;
        }
        steps = Math.min(30, steps);
        for (let index = 0; index < steps; index++) {
            device.notify_discrete_scroll(
                GLib.get_monotonic_time(),
                direction,
                Clutter.ScrollSource.WHEEL
            );
        }
    }

    /**
     * 向虚拟指针注入二维滚轮事件；优先使用连续平滑滚动保留浮点步长精度，不可用时回退离散滚动。
     * @param {Clutter.VirtualInputDevice} device 虚拟指针设备
     * @param {number} deltaX 水平滚轮增量（正数向左、负数向右）
     * @param {number} deltaY 垂直滚轮增量（正数向上、负数向下）
     */
    _emitWheelScroll(device, deltaX, deltaY) {
        const validX = Number.isFinite(deltaX) && deltaX !== 0;
        const validY = Number.isFinite(deltaY) && deltaY !== 0;
        if (!validX && !validY) {
            return;
        }
        if (typeof device.notify_scroll_continuous === 'function') {
            try {
                const dx = validX ? -deltaX * CONTINUOUS_SCROLL_PIXELS_PER_STEP : 0;
                const dy = validY ? -deltaY * CONTINUOUS_SCROLL_PIXELS_PER_STEP : 0;
                const finishFlags = Clutter.ScrollFinishFlags
                    ? Clutter.ScrollFinishFlags.NONE
                    : 0;
                device.notify_scroll_continuous(
                    GLib.get_monotonic_time(),
                    dx,
                    dy,
                    Clutter.ScrollSource.WHEEL,
                    finishFlags
                );
                return;
            } catch (_e) {
                // 部分旧版 Mutter 签名或枚举不兼容时安全回退离散滚轮
            }
        }
        if (validY) {
            const verticalDirection = deltaY > 0
                ? Clutter.ScrollDirection.UP
                : Clutter.ScrollDirection.DOWN;
            this._emitDiscreteScrollSteps(device, verticalDirection, deltaY, 'y');
        }
        if (validX) {
            const horizontalDirection = deltaX > 0
                ? Clutter.ScrollDirection.LEFT
                : Clutter.ScrollDirection.RIGHT;
            this._emitDiscreteScrollSteps(device, horizontalDirection, deltaX, 'x');
        }
    }

    /**
     * 向当前焦点应用注入离散垂直滚轮事件（兼容旧客户端入口）。
     *
     * 使用离散滚动而非伪造输入设备节点，避免依赖 ydotool/uinput 权限；
     * deltaY 的正负遵循 Winit/Clutter 滚轮方向，正数向上、负数向下。
     * @param {string} authToken 能力令牌
     * @param {number} deltaY 垂直滚轮增量
     * @returns {boolean} 是否成功注入
     */
    SimulateScroll(authToken, deltaY) {
        return this.SimulateScroll2D(authToken, 0, deltaY);
    }

    /**
     * 向当前焦点应用注入离散二维滚轮事件（支持横向与纵向长截图）。
     *
     * 方向遵循 Winit 约定：deltaX 正数向左滚动、负数向右滚动；
     * deltaY 正数向上滚动、负数向下滚动。
     * @param {string} authToken 能力令牌
     * @param {number} deltaX 水平滚轮增量
     * @param {number} deltaY 垂直滚轮增量
     * @returns {boolean} 是否成功注入
     */
    SimulateScroll2D(authToken, deltaX, deltaY) {
        return this.SimulateScrollAt(authToken, deltaX, deltaY, false, 0, 0);
    }

    /**
     * 向指定物理锚点（通常为长截图选区中心）命中的窗口注入离散二维滚轮事件。
     * @param {string} authToken 能力令牌
     * @param {number} deltaX 水平滚轮增量
     * @param {number} deltaY 垂直滚轮增量
     * @param {boolean} hasAnchor 是否提供物理锚点坐标
     * @param {number} anchorX 物理聚焦锚点 X
     * @param {number} anchorY 物理聚焦锚点 Y
     * @returns {boolean} 是否成功注入
     */
    SimulateScrollAt(authToken, deltaX, deltaY, hasAnchor, anchorX, anchorY) {
        if (!this._isAuthorized(authToken))
            return false;

        const validX = Number.isFinite(deltaX) && deltaX !== 0;
        const validY = Number.isFinite(deltaY) && deltaY !== 0;
        if (!validX && !validY)
            return false;

        const device = this._getVirtualPointer();
        if (!device)
            return false;

        let restorePointer = null;
        try {
            if (hasAnchor && Number.isFinite(anchorX) && Number.isFinite(anchorY)) {
                this._focusWindowAtPointer(anchorX, anchorY);
                if (typeof device.notify_absolute_motion === 'function') {
                    const [prevX, prevY] = global.get_pointer();
                    const anchorStage = this._physicalAreaToStage(anchorX, anchorY, 2, 2);
                    device.notify_absolute_motion(
                        GLib.get_monotonic_time(),
                        anchorStage.x,
                        anchorStage.y
                    );
                    restorePointer = [prevX, prevY];
                }
            } else {
                this._focusWindowAtPointer();
            }
            this._emitWheelScroll(device, deltaX, deltaY);
            return true;
        } catch (e) {
            console.error('Snapin 注入滚轮事件失败:', e);
            return false;
        } finally {
            if (restorePointer && typeof device.notify_absolute_motion === 'function') {
                device.notify_absolute_motion(
                    GLib.get_monotonic_time(),
                    restorePointer[0],
                    restorePointer[1]
                );
            }
        }
    }

    /**
     * 临时从合成器视图隐藏指定标题窗口并执行截屏回调。
     * @param {string} excludeTitle 需要在抓帧时隐藏的窗口标题
     * @param {Function} task 异步抓帧函数
     */
    async _withExcludedActors(excludeTitle, task) {
        const actors = global.get_window_actors().filter(actor => {
            const win = actor.get_meta_window();
            return win && win.get_title() === excludeTitle;
        });
        const previousOpacities = actors.map(actor => [actor, actor.opacity]);
        try {
            for (const actor of actors) {
                actor.set_opacity(0);
            }
            if (actors.length > 0) {
                await new Promise(resolve => {
                    GLib.timeout_add(GLib.PRIORITY_DEFAULT, 16, () => {
                        resolve();
                        return GLib.SOURCE_REMOVE;
                    });
                });
            }
            return await task();
        } finally {
            for (const [actor, opacity] of previousOpacities) {
                actor.set_opacity(opacity);
            }
        }
    }

    /**
     * 打开唯一目标截图路径的写入流，优先直接独占创建以跳过 `.goutputstream-*` 临时文件重命名。
     * @param {string} targetPath 运行时 tmpfs 目标 PNG 路径
     */
    _openCaptureStream(targetPath) {
        const file = Gio.File.new_for_path(targetPath);
        try {
            return file.create(Gio.FileCreateFlags.PRIVATE, null);
        } catch (_e) {
            return file.replace(null, false, Gio.FileCreateFlags.REPLACE_DESTINATION, null);
        }
    }

    /**
     * 截取全屏并在合成器抓帧瞬间隐藏指定标题的窗口。
     *
     * @param {string} targetPath 存储目标 PNG 路径
     * @param {string} excludeTitle 需要在抓帧时隐藏的窗口标题
     * @param {boolean} includeCursor 是否包含鼠标指针
     * @returns {boolean} 是否捕获成功
     */
    async CaptureFullscreenExcludingTitle(authToken, targetPath, excludeTitle, includeCursor) {
        if (!this._isAuthorized(authToken) || !this._isAllowedCapturePath(targetPath)) {
            return false;
        }
        try {
            return await this._withExcludedActors(excludeTitle, async () => {
                const screenshot = new Shell.Screenshot();
                const stream = this._openCaptureStream(targetPath);
                try {
                    await screenshot.screenshot(Boolean(includeCursor), stream);
                } finally {
                    stream.close(null);
                }
                return true;
            });
        } catch (e) {
            console.error('Snapin 排除覆盖层截屏失败:', e);
            return false;
        }
    }

    /**
     * 仅抓取并编码指定物理选区（排除覆盖层窗口），彻底消除整屏 4K PNG 往返编解码浪费。
     *
     * 返回格式为 `"offsetX,offsetY"`，表示导出的选区图左上角到请求物理选区左上角的偏移像素；
     * 遇到包含光标、跨异构缩放多屏或非法区域等情形时返回空字符串，交由宿主无缝回退全屏抓取。
     */
    async CaptureAreaExcludingTitle(
        authToken,
        targetPath,
        excludeTitle,
        x,
        y,
        width,
        height,
        includeCursor,
    ) {
        if (
            !this._isAuthorized(authToken)
            || !this._isAllowedCapturePath(targetPath)
            || includeCursor
        ) {
            return '';
        }
        if (width <= 0 || height <= 0 || x < 0 || y < 0) {
            return '';
        }
        const bounds = this._physicalSelectionToAlignedStage(x, y, width, height);
        if (!bounds) {
            return '';
        }
        try {
            return await this._withExcludedActors(excludeTitle, async () => {
                const screenshot = new Shell.Screenshot();
                const stream = this._openCaptureStream(targetPath);
                try {
                    await screenshot.screenshot_area(
                        bounds.stageX,
                        bounds.stageY,
                        bounds.stageW,
                        bounds.stageH,
                        stream,
                    );
                } finally {
                    stream.close(null);
                }
                return `${bounds.offsetX},${bounds.offsetY}`;
            });
        } catch (e) {
            console.error('Snapin 排除覆盖层区域截屏失败:', e);
            return '';
        }
    }

    /**
     * 建立一次连续录屏流并返回 PipeWire 节点号。
     *
     * 物理像素区域会按显示器缩放换算成 Mutter stage 坐标；录制期间不再逐帧隐藏
     * Snapin 窗口，从而避免屏幕闪烁。
     */
    async StartRecordingStream(authToken, x, y, width, height, includeCursor) {
        if (!this._isAuthorized(authToken) || width <= 0 || height <= 0)
            throw new Error('录屏流参数无效');
        await this._closeRecordingStream();
        try {
            const remoteReply = await this._mutterCall(
                'org.gnome.Mutter.RemoteDesktop',
                '/org/gnome/Mutter/RemoteDesktop',
                'org.gnome.Mutter.RemoteDesktop',
                'CreateSession', null, '(o)');
            const remotePath = remoteReply.deep_unpack()[0];
            this._recordingRemoteDesktopPath = remotePath;
            const sidReply = await this._mutterCall(
                'org.gnome.Mutter.RemoteDesktop', remotePath,
                'org.freedesktop.DBus.Properties', 'Get',
                new GLib.Variant('(ss)', [
                    'org.gnome.Mutter.RemoteDesktop.Session', 'SessionId',
                ]), '(v)');
            const sessionId = sidReply.deep_unpack()[0].deep_unpack();
            const screenReply = await this._mutterCall(
                'org.gnome.Mutter.ScreenCast', '/org/gnome/Mutter/ScreenCast',
                'org.gnome.Mutter.ScreenCast', 'CreateSession',
                new GLib.Variant('(a{sv})', [{
                    'remote-desktop-session-id': GLib.Variant.new_string(sessionId),
                }]), '(o)');
            this._recordingScreenCastPath = screenReply.deep_unpack()[0];
            await this._mutterCall(
                'org.gnome.Mutter.RemoteDesktop', remotePath,
                'org.gnome.Mutter.RemoteDesktop.Session', 'Start', null, null);
            const area = this._physicalAreaToStage(x, y, width, height);
            const streamReply = await this._mutterCall(
                'org.gnome.Mutter.ScreenCast', this._recordingScreenCastPath,
                'org.gnome.Mutter.ScreenCast.Session', 'RecordArea',
                new GLib.Variant('(iiiia{sv})', [
                    area.x, area.y, area.width, area.height, {
                        'cursor-mode': GLib.Variant.new_uint32(includeCursor ? 1 : 0),
                        'is-recording': GLib.Variant.new_boolean(true),
                    },
                ]), '(o)');
            this._recordingStreamPath = streamReply.deep_unpack()[0];
            const nodePromise = new Promise((resolve, reject) => {
                this._recordingSignalId = Gio.DBus.session.signal_subscribe(
                    'org.gnome.Mutter.ScreenCast',
                    'org.gnome.Mutter.ScreenCast.Stream',
                    'PipeWireStreamAdded', this._recordingStreamPath, null,
                    Gio.DBusSignalFlags.NONE,
                    (_connection, _sender, _path, _iface, _signal, parameters) => {
                        const [nodeId] = parameters.deep_unpack();
                        resolve(nodeId);
                    });
                GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 5, () => {
                    reject(new Error('等待 PipeWire 录屏节点超时'));
                    return GLib.SOURCE_REMOVE;
                });
            });
            await this._mutterCall(
                'org.gnome.Mutter.ScreenCast', this._recordingStreamPath,
                'org.gnome.Mutter.ScreenCast.Stream', 'Start', null, null);
            return await nodePromise;
        } catch (e) {
            console.error('Snapin 启动连续录屏流失败:', e);
            await this._closeRecordingStream();
            throw e;
        }
    }

    /** 停止连续录屏流并释放 Mutter 会话。 */
    async StopRecordingStream(authToken) {
        if (!this._isAuthorized(authToken)) return false;
        await this._closeRecordingStream();
        return true;
    }

    async _closeRecordingStream() {
        if (this._recordingSignalId) {
            Gio.DBus.session.signal_unsubscribe(this._recordingSignalId);
            this._recordingSignalId = 0;
        }
        if (this._recordingStreamPath) {
            try {
                await this._mutterCall(
                    'org.gnome.Mutter.ScreenCast', this._recordingStreamPath,
                    'org.gnome.Mutter.ScreenCast.Stream', 'Stop', null, null);
            } catch (e) {
                console.debug('停止 PipeWire 录屏流时会话已关闭:', e.message);
            }
            this._recordingStreamPath = null;
        }
        if (this._recordingRemoteDesktopPath) {
            try {
                await this._mutterCall(
                    'org.gnome.Mutter.RemoteDesktop', this._recordingRemoteDesktopPath,
                    'org.gnome.Mutter.RemoteDesktop.Session', 'Stop', null, null);
            } catch (e) {
                console.debug('停止 RemoteDesktop 录屏会话时已关闭:', e.message);
            }
            this._recordingRemoteDesktopPath = null;
        }
        this._recordingScreenCastPath = null;
    }

    _mutterCall(destination, path, iface, method, parameters, replyType) {
        return new Promise((resolve, reject) => {
            Gio.DBus.session.call(
                destination, path, iface, method, parameters,
                replyType ? GLib.VariantType.new(replyType) : null,
                Gio.DBusCallFlags.NONE, 10000, null,
                (connection, result) => {
                    try {
                        resolve(connection.call_finish(result));
                    } catch (e) {
                        reject(e);
                    }
                });
        });
    }

    /** 将截图物理坐标换算为当前显示器 stage 坐标。 */
    _physicalAreaToStage(x, y, width, height) {
        const primary = global.display.get_primary_monitor();
        const scale = global.display.get_monitor_scale(primary);
        const geometry = global.display.get_monitor_geometry(primary);
        return {
            x: Math.round(geometry.x + x / scale),
            y: Math.round(geometry.y + y / scale),
            width: Math.max(2, Math.round(width / scale)),
            height: Math.max(2, Math.round(height / scale)),
        };
    }

    /**
     * 将物理像素选区外扩对齐到 4 逻辑像素网格的 stage 矩形。
     *
     * 对所有常见 25% 步进缩放（1.0/1.25/1.5/1.75/2.0/2.25/2.5/3.0），4 逻辑像素乘以
     * 缩放比恒为精确整数，从而彻底消除 Mutter 分数缩放取整引起的 1 像素抖动。
     */
    _physicalSelectionToAlignedStage(x, y, width, height) {
        const nMonitors = global.display.get_n_monitors();
        const primary = global.display.get_primary_monitor();
        const scale = global.display.get_monitor_scale(primary);
        const geometry = global.display.get_monitor_geometry(primary);
        if (!Number.isFinite(scale) || scale <= 0) {
            return null;
        }
        // 非 0.25 倍数缩放或异构缩放/主屏非虚拟左上角多屏环境交由全屏路径处理，避免坐标偏移。
        if (Math.abs(scale * 4 - Math.round(scale * 4)) > 1e-4) {
            return null;
        }
        let minStageX = geometry.x;
        let minStageY = geometry.y;
        let maxStageRight = geometry.x + geometry.width;
        let maxStageBottom = geometry.y + geometry.height;
        if (nMonitors > 1) {
            for (let i = 0; i < nMonitors; i++) {
                if (Math.abs(global.display.get_monitor_scale(i) - scale) > 1e-4) {
                    return null;
                }
                const g = global.display.get_monitor_geometry(i);
                minStageX = Math.min(minStageX, g.x);
                minStageY = Math.min(minStageY, g.y);
                maxStageRight = Math.max(maxStageRight, g.x + g.width);
                maxStageBottom = Math.max(maxStageBottom, g.y + g.height);
            }
            if (minStageX !== geometry.x || minStageY !== geometry.y) {
                return null;
            }
        }

        const rawLeft = x / scale;
        const rawTop = y / scale;
        const rawRight = (x + width) / scale;
        const rawBottom = (y + height) / scale;

        const alignStep = 4;
        const localStageX = Math.max(0, Math.floor(rawLeft / alignStep) * alignStep);
        const localStageY = Math.max(0, Math.floor(rawTop / alignStep) * alignStep);
        const maxLocalW = Math.max(2, maxStageRight - geometry.x - localStageX);
        const maxLocalH = Math.max(2, maxStageBottom - geometry.y - localStageY);
        const stageW = Math.min(maxLocalW, Math.max(2, Math.ceil(rawRight) - localStageX));
        const stageH = Math.min(maxLocalH, Math.max(2, Math.ceil(rawBottom) - localStageY));

        const offsetX = Math.max(0, x - Math.round(localStageX * scale));
        const offsetY = Math.max(0, y - Math.round(localStageY * scale));
        return {
            stageX: geometry.x + localStageX,
            stageY: geometry.y + localStageY,
            stageW,
            stageH,
            offsetX,
            offsetY,
        };
    }

    /**
     * 枚举当前活动工作区可见窗口的几何矩形。
     *
     * 坐标使用逻辑像素并附带所在显示器缩放比，由 Rust 侧换算为物理像素；
     * 返回 JSON 字符串而不是复杂 GJS 数组，避免跨 D-Bus 边界编解码风险。
     * 顺序为窗口堆叠顺序（底层到顶层），调用方反向查找顶层窗口。
     * @returns {string} 窗口 JSON 数组
     */
    ListWindows(authToken) {
        if (!this._isAuthorized(authToken)) {
            return '[]';
        }
        try {
            const activeWorkspace = global.workspace_manager.get_active_workspace();
            const allowedTypes = new Set([
                Meta.WindowType.NORMAL,
                Meta.WindowType.DIALOG,
                Meta.WindowType.MODAL_DIALOG,
                Meta.WindowType.UTILITY,
            ]);
            const windows = [];
            for (const actor of global.get_window_actors()) {
                const win = actor.meta_window;
                if (!win || win.minimized) {
                    continue;
                }
                if (!allowedTypes.has(win.get_window_type())) {
                    continue;
                }
                if (!win.located_on_workspace(activeWorkspace) && !win.is_on_all_workspaces()) {
                    continue;
                }
                const title = win.get_title() || '';
                const wmClass = (win.get_wm_class() || '').toLowerCase();
                if (title === 'Snapin' || wmClass.includes('snapin')) {
                    continue;
                }
                const rect = win.get_frame_rect();
                if (!rect || rect.width <= 0 || rect.height <= 0) {
                    continue;
                }
                const monitor = win.get_monitor();
                const scale = monitor >= 0 ? global.display.get_monitor_scale(monitor) : 1;
                windows.push({
                    x: rect.x,
                    y: rect.y,
                    width: rect.width,
                    height: rect.height,
                    scale,
                });
            }
            return JSON.stringify(windows);
        } catch (e) {
            console.error('Snapin 枚举窗口失败:', e);
            return '[]';
        }
    }
}

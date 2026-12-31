const Clutter = imports.gi.Clutter;
const Meta = imports.gi.Meta;
const St = imports.gi.St;
const Gio = imports.gi.Gio;
const Main = imports.ui.main;
const DND = imports.ui.dnd;
const PopupMenu = imports.ui.popupMenu;
const Applet = imports.ui.applet;
const SignalManager = imports.misc.signalManager;
const WindowUtils = imports.misc.windowUtils;
const Mainloop = imports.mainloop;

const {tryFn, unref, spawn_async, getDesktopActionIcon} = imports.misc.util;
const Me = imports.ui.extension.getCurrentExtension();
const {
    CLOSE_BTN_SIZE,
    CLOSED_BUTTON_STYLE,
    OPACITY_OPAQUE,
    RESERVE_KEYS,
    FavType
} = Me.imports.constants;

const convertRange = function(value, r1, r2) {
    return ((value - r1[0]) * (r2[1] - r2[0])) / (r1[1] - r1[0]) + r2[0];
};

const setOpacity = (peekTime, window_actor, targetOpacity, cb) => {
    const opacity = convertRange(targetOpacity, [0, 100], [0, 255]);

    const easeConfig = {
        duration: peekTime,
        mode: Clutter.AnimationMode.EASE_OUT_QUAD,
        opacity: opacity > 255 ? 255 : opacity,
    };

    if (typeof cb === 'function') {
        easeConfig.onStopped = cb;
    }

    window_actor.ease(easeConfig);
};

var AppMenuButtonRightClickMenu = class AppMenuButtonRightClickMenu extends Applet.AppletPopupMenu {
    constructor(params, orientation) {
        super(params, orientation);
        this.state = params.state;
        this.groupState = params.groupState;

        this.signals = new SignalManager.SignalManager(null);
        this.signals.connect(this, 'open-state-changed', (...args) => this.onToggled(...args));
    }

    monitorMoveWindows(i) {
        if (this.state.settings.monitorMoveAllWindows) {
            const metaWindows = this.groupState.metaWindows.slice();
            while (metaWindows.length > 0) {
                const metaWindow = metaWindows[0];
                if (metaWindow === this.groupState.lastFocused) {
                    Main.activateWindow(metaWindow, global.get_current_time());
                }
                metaWindow.move_to_monitor(i);
                metaWindows.splice(0, 1);
            }
        } else {
            this.groupState.lastFocused.move_to_monitor(i);
            Main.activateWindow(this.groupState.lastFocused, global.get_current_time());
        }
    }

    populateMenu() {
        this.signals.disconnectAllSignals();
        this.signals.connect(this, 'open-state-changed', (...args) => this.onToggled(...args));

        let item;
        let length;
        const hasWindows = this.groupState.metaWindows.length > 0;
        const isWindowBacked = this.groupState.app.is_window_backed();

        const createMenuItem = (opts = {label: '', icon: null}) => {
            if (opts.icon) {
                return new PopupMenu.PopupIconMenuItem(opts.label, opts.icon, St.IconType.SYMBOLIC);
            }
            return new PopupMenu.PopupMenuItem(opts.label);
        };

        // TODO: When no windows exist on the active workspace, but do on another,
        // we should detect those cases and offer workspace options if they are pinned. Otherwise,
        // user needs to switch workspaces just to switch the window back. This should behave this way
        // when showAllWorkspaces is disabled as well since its a UX problem.
        if (hasWindows) {
            const windowMenu = new PopupMenu.PopupSubMenuMenuItem(_('Window management'));
            this.addMenuItem(windowMenu);

            // Always on top
            const lastFocused = this.groupState.lastFocused;
            item = new PopupMenu.PopupSwitchMenuItem(_('Always on top'), !!lastFocused && lastFocused.is_above());
            this.signals.connect(item, 'toggled', (item, state) => {
                if (state) {
                    this.groupState.lastFocused.make_above();
                } else {
                    this.groupState.lastFocused.unmake_above();
                }
                this.close();
            });
            windowMenu.menu.addMenuItem(item);

            // Visible on all workspaces
            length = global.workspace_manager.n_workspaces;
            const onAllWorkspaces = !!lastFocused && lastFocused.is_on_all_workspaces();
            if (length > 1) {
                item = new PopupMenu.PopupSwitchMenuItem(_('Visible on all workspaces'), onAllWorkspaces);
                this.signals.connect(item, 'toggled', (item, state) => {
                    if (state) {
                        this.groupState.lastFocused.stick();
                        this.state.trigger('addWindowToAllWorkspaces', this.groupState.lastFocused);
                    } else {
                        this.groupState.lastFocused.unstick();
                        // Always index windows from all workspaces while showAllWorkspaces is enabled
                        if (!this.state.settings.showAllWorkspaces) {
                            this.state.removingWindowFromWorkspaces = true;
                            this.state.trigger('removeWindowFromOtherWorkspaces', this.groupState.lastFocused);
                        }
                    }
                    this.close();
                });
                windowMenu.menu.addMenuItem(item);
            }

            // Move to another workspace
            if (length > 1 && !onAllWorkspaces) {
                item = new PopupMenu.PopupSubMenuMenuItem(_('Move to another workspace'));
                windowMenu.menu.addMenuItem(item);

                const connectWorkspaceEvent = (ws, j) => {
                    this.signals.connect(ws, 'activate', () => {
                        this.groupState.lastFocused.change_workspace(global.workspace_manager.get_workspace_by_index(j));
                    });
                };
                for (let i = 0; i < length; i++) {
                    // Make the index a local variable to pass to function
                    const j = i;
                    const name = Main.workspace_names[i] ? Main.workspace_names[i] : Main._makeDefaultWorkspaceName(i);
                    const menuItem = createMenuItem({label: _(name)});
                    const ws = this.groupState.lastFocused.get_workspace();

                    if (ws && i === ws.index()) {
                        menuItem.setSensitive(false);
                    }

                    connectWorkspaceEvent(menuItem, j);
                    item.menu.addMenuItem(menuItem);
                }
            }

            // Monitors
            if (Main.layoutManager.monitors.length > 1) {
                const connectMonitorEvent = (item, i) => {
                    this.signals.connect(item, 'activate', () => this.monitorMoveWindows(i));
                };
                for (let i = 0, len = Main.layoutManager.monitors.length; i < len; i++) {
                    if (!this.groupState.lastFocused || i === this.groupState.lastFocused.get_monitor()) {
                        continue;
                    }
                    item = createMenuItem({
                        label: Main.layoutManager.monitors.length === 2 ?
                            _('Move to the other monitor')
                            : _('Move to monitor ') + (i + 1)
                    });
                    connectMonitorEvent(item, i);
                    windowMenu.menu.addMenuItem(item);
                }
            }
            this.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        }

        // Preferences
        const subMenu = new PopupMenu.PopupSubMenuMenuItem(_('Applet preferences'));
        this.addMenuItem(subMenu);

        item = createMenuItem({label: _('About...'), icon: 'xsi-dialog-question'});
        this.signals.connect(item, 'activate', () => this.state.trigger('openAbout'));
        subMenu.menu.addMenuItem(item);

        item = createMenuItem({label: _('Configure...'), icon: 'xsi-preferences'});
        this.signals.connect(item, 'activate', () => this.state.trigger('configureApplet'));
        subMenu.menu.addMenuItem(item);

        item = createMenuItem({label: _("Remove '%s'").format(_("Grouped window list")), icon: 'xsi-edit-delete'});
        this.signals.connect(item, 'activate', (actor, event) => this.state.trigger('removeApplet', event));

        subMenu.menu.addMenuItem(item);
        this.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        if (this.state.settings.showRecent) {
            // Recent Files
            const recentItems = this.state.trigger('getRecentItems');
            const items = [];

            for (let i = 0, len = recentItems.length; i < len; i++) {
                const mimeType = recentItems[i].get_mime_type();
                const appInfo = Gio.app_info_get_default_for_type(mimeType, false);
                if (appInfo && this.groupState.appInfo && appInfo.get_id() === this.groupState.appId) {
                    items.push(recentItems[i]);
                }
            }
            let itemsLength = items.length;

            if (itemsLength > 0) {
                const subMenu = new PopupMenu.PopupSubMenuMenuItem(_('Recent'));
                this.addMenuItem(subMenu);
                const num = 10;
                if (itemsLength > num) {
                    itemsLength = num;
                }
                const handleRecentLaunch = (item, i) => {
                    this.signals.connect(item, 'activate', () => {
                        Gio.app_info_launch_default_for_uri(items[i].get_uri(), global.create_app_launch_context())
                    });
                };
                for (let i = 0; i < itemsLength; i++) {
                    item = createMenuItem({label: _(items[i].get_short_name()), icon: 'xsi-list-add'});
                    handleRecentLaunch(item, i);
                    subMenu.menu.addMenuItem(item);
                }
                this.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
            }
        }

        if (Main.gpu_offload_supported && !hasWindows) {
            item = createMenuItem({label: _("Run with dedicated GPU"), icon: 'xsi-cpu'});

            this.signals.connect(item, 'activate', () => this.groupState.trigger('launchNewInstance', true));

            this.addMenuItem(item);
            this.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        }

        // Actions
        tryFn(() => {
            if (!this.groupState.appInfo) return;
            const actions = this.groupState.appInfo.list_actions();
            if (actions) {
                this.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
                const handleAction = (action) => {
                    let icon = getDesktopActionIcon(action);
                    if (icon == null)
                        icon = 'xsi-empty-icon';

                    item = createMenuItem({
                        label: _(this.groupState.appInfo.get_action_name(action)),
                        icon
                    });

                    this.signals.connect(item, 'activate', () => {
                        this.groupState.appInfo.launch_action(action, global.create_app_launch_context());
                    });
                };

                for (let i = 0, len = actions.length; i < len; i++) {
                    handleAction(actions[i]);
                    this.addMenuItem(item);
                }
                this.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
            }
        }, () => {
            if (isWindowBacked) {
                this.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
            }
        });

        // Pin/unpin, shortcut handling
        if (!isWindowBacked) {
            let label, icon;
            if (this.groupState.isFavoriteApp) {
                label = _('Unpin from Panel');
                icon = 'xsi-unpin';
            } else {
                label = _('Pin to Panel');
                icon = 'xsi-pin';
            }
            this.pinToggleItem = createMenuItem({label, icon});
            this.signals.connect(this.pinToggleItem, 'activate', (...args) => this.toggleFavorite(...args));
            this.addMenuItem(this.pinToggleItem);
        } else {
            this.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
            item = createMenuItem({label: _('Create Shortcut'), icon: 'xsi-list-add'});
            this.signals.connect(item, 'activate', (...args) => this.createShortcut(...args));
            this.addMenuItem(item);
        }
        this.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        // Window controls
        if (hasWindows) {
            const metaWindowActor = this.groupState.lastFocused.get_compositor_private();
            // Miscellaneous
            if (metaWindowActor && metaWindowActor.opacity !== 255) {
                item = createMenuItem({label: _('Restore to full opacity')});
                this.signals.connect(item, 'activate', () => metaWindowActor.set_opacity(255));
                this.addMenuItem(item);
            }

            if (this.groupState.lastFocused.minimized) {
                item = createMenuItem({label: _('Restore'), icon: 'xsi-empty-icon'});
                this.signals.connect(item, 'activate', () => {
                    Main.activateWindow(this.groupState.lastFocused, global.get_current_time());
                });
            } else {
                item = createMenuItem({label: _('Minimize'), icon: 'xsi-empty-icon'});
                this.signals.connect(item, 'activate', () => this.groupState.lastFocused.minimize());
            }
            this.addMenuItem(item);

            if (this.groupState.lastFocused.get_maximized()) {
                item = createMenuItem({label: _('Unmaximize'), icon: 'xsi-empty-icon'});
                this.signals.connect(item, 'activate', () => {
                    this.groupState.lastFocused.unmaximize(
                        Meta.MaximizeFlags.HORIZONTAL | Meta.MaximizeFlags.VERTICAL
                    );
                });
            } else {
                item = createMenuItem({label: _('Maximize'), icon: 'xsi-empty-icon'});
                this.signals.connect(item, 'activate', () => {
                    this.groupState.lastFocused.maximize(
                        Meta.MaximizeFlags.HORIZONTAL | Meta.MaximizeFlags.VERTICAL
                    );
                });
            }
            this.addMenuItem(item);
            item.setSensitive(this.groupState.lastFocused.can_maximize());

            if (this.groupState.metaWindows && this.groupState.metaWindows.length > 1) {
                // Close others
                item = createMenuItem({label: _('Close others'), icon: 'xsi-window-close'});
                this.signals.connect(item, 'activate', () => {
                    this.groupState.metaWindows.forEach( metaWindow => {
                        if (metaWindow !== this.groupState.lastFocused && !metaWindow._needsAttention) {
                            metaWindow.delete(global.get_current_time());
                        }
                    });
                });
                this.addMenuItem(item);
                // Close all
                // TODO: We should detect if windows from this group are on another workspace
                // and close windows across all workspaces while showAllWorkspaces is enabled.
                // Ditto for 'Close others'.
                item = createMenuItem({label: _('Close all'), icon: 'xsi-exit'});
                this.signals.connect(item, 'activate', () => {
                    if (!this.groupState.isFavoriteApp) {
                        this.groupState.set({willUnmount: true});
                    }
                    this.groupState.app.request_quit();
                });
                this.addMenuItem(item);
                this.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
            } else {
                item = createMenuItem({label: _('Close'), icon: 'xsi-edit-delete'});
                this.signals.connect(item, 'activate', () => {
                    this.groupState.lastFocused.delete(global.get_current_time());
                });
                this.addMenuItem(item);
                this.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
            }
        }
    }

    onToggled(actor, isOpening) {
        this.state.set({menuOpen: this.isOpen});
    }

    toggle() {
        if (!this.isOpen) {
            this.removeAll();
            this.populateMenu();
        }

        Applet.AppletPopupMenu.prototype.toggle.call(this);
    }

    toggleFavorite() {
        if (this.groupState.isFavoriteApp) {
            this.state.trigger('removeFavorite', this.groupState.appId);
        } else if (!this.groupState.app.is_window_backed()) {
            this.state.trigger('addFavorite', {
                appId: this.groupState.appId,
                app: this.groupState.app,
                pos: -1
            });
        }
    }

    createShortcut() {
        const proc = this.groupState.lastFocused.get_pid();
        const cmd = [
            'bash',
            '-c',
            'python3 /usr/share/cinnamon/applets/grouped-window-list@cinnamon.org/utils.py get_process ' + proc.toString()
        ];
        spawn_async(cmd, (stdout) => {
            if (stdout) {
                setTimeout(() => {
                    this.state.trigger('addFavorite', {appId: stdout.trim(), app: null, pos: -1});
                    this.state.trigger('refreshCurrentWorkspace');
                }, 2000);
            }
        });
    }

    destroy() {
        this.signals.disconnectAllSignals();
        super.destroy();
        unref(this, RESERVE_KEYS);
    }
}

var HoverMenuController = class HoverMenuController extends PopupMenu.PopupMenuManager {
    constructor(actor, groupState) {
        super({actor}, false); // owner, shouldGrab
        this.groupState = groupState;
        this.connectId = this.groupState.connect({
            thumbnailMenuEntered: ({thumbnailMenuEntered}) => {
                this.shouldGrab = thumbnailMenuEntered;
                this._onMenuOpenState(this._menus[0], this._menus[0].isOpen);
                this.groupState.trigger('checkFocusStyle');
                if (!this.grabbed) return;
                if (!thumbnailMenuEntered) this._ungrab();
            }
        });
    }

    _onEventCapture() {
        return false;
    }

    destroy() {
        this.groupState.disconnect(this.connectId);
        super.destroy();
    }

    _onMenuOpenState(menu, open) {
        if (open) {
            if (this._activeMenu && this._activeMenu.isChildMenu(menu)) {
                this._menuStack.push(this._activeMenu);
            }
            this._activeMenu = menu;
        } else {
            if (this._menuStack.length > 0) {
                this._activeMenu = this._menuStack.pop();
                if (menu.sourceActor)
                    this._didPop = true;
            }
        }
    }
}

class WindowThumbnailDraggable extends DND._Draggable {
    constructor(actor, menu) {
        super(actor, {manualMode: true}, menu.scrollView);
        this.menu = menu;
    }

    _setDragActorPosition() {
        const [x, y] = this.menu.scrollView.get_transformed_position();
        const [width, height] = this.menu.scrollView.get_transformed_size();
        const [dragWidth, dragHeight] = this._dragActor.get_size();
        this._dragActor.set_position(
            Math.max(x, Math.min(this._dragX + this._dragOffsetX, x + width - dragWidth)),
            Math.max(y, Math.min(this._dragY + this._dragOffsetY, y + height - dragHeight))
        );
    }
}

class WindowThumbnail {
    constructor(params) {
        this.state = params.state;
        this.stateConnectId = this.state.connect({
            scrollActive: () => {
                this.destroyOverlayPreview();
            },
            thumbnailCloseButtonOffset: ({thumbnailCloseButtonOffset}) => {
                this.button.style = CLOSED_BUTTON_STYLE + `position: ${thumbnailCloseButtonOffset}px -2px;`;
            }
        });
        this.groupState = params.groupState;
        this.connectId = this.groupState.connect({
            isFavoriteApp: () => this.handleFavorite(),
            lastFocused: () => {
                if (!this.groupState || !this.groupState.metaWindows || this.groupState.metaWindows.length === 0) {
                    return;
                }
                this.isFocused = this.groupState.lastFocused === this.metaWindow;
                this.onFocusWindowChange();
            },
            windowCount: () => this.refreshThumbnail()
        });

        this.menu = params.menu;
        this.metaWindow = params.metaWindow;
        this.index = params.index;

        this.get_thumb_id = 0;

        this.metaWindowActor = null;
        this.thumbnailPadding = 16;
        this.willUnmount = false;
        this.stopClick = false;
        this.entered = false;
        this.isFocused = false;
        this.signals = new SignalManager.SignalManager(null);

        // Inherit the theme from the alt-tab menu'
        this.actor = new St.BoxLayout({
            name: 'this.actor',
            style_class: 'item-box',
            important: true,
            reactive: true,
            track_hover: true,
            vertical: true,
            can_focus: true,
            style: 'border-width:2px;padding:' + 3 * global.ui_scale + 'px;'
        });
        this.actor._delegate = this;
        // Override with own theme.
        this.thumbnailActor = new St.Bin({
            style_class: 'thumbnail',
            important: true
        });

        this.container = new St.BoxLayout();

        this.bin = new St.BoxLayout({
            y_expand: false
        });

        const label = new St.Label({
            style_class: 'grouped-window-list-thumbnail-label',
            important: true
        });

        this.labelContainer = new St.Bin({
            y_align: St.Align.MIDDLE,
            x_expand: true,
            child: label
        });
        this.container.add_actor(this.labelContainer);

        this.button = new St.Button({
            style_class: 'window-close',
            reactive: true,
            width: CLOSE_BTN_SIZE,
            height: CLOSE_BTN_SIZE,
            style: CLOSED_BUTTON_STYLE + `position: ${this.state.thumbnailCloseButtonOffset}px -2px;`
        });

        this.button.set_opacity(0);
        this.bin.add_actor(this.container);
        this.bin.add_actor(this.button);
        this.actor.add_actor(this.bin);
        this.actor.add_actor(this.thumbnailActor);

        // Use the normal drag threshold and Escape cancellation.
        // Keep the original thumbnail in the menu.
        this._draggable = new WindowThumbnailDraggable(this.actor, this.menu);
        this.signals.connect(this.actor, 'button-press-event', (actor, event) => {
            if (event.get_button() !== 1
                || this.button.contains(event.get_source()) || this.state.panelEditMode) {
                return false;
            }
            return this._draggable._onButtonPress(actor, event);
        });
        this.signals.connect(this._draggable, 'drag-begin', () => this.menu.beginThumbnailDrag(this));
        this.signals.connect(this._draggable, 'drag-end', () => this.menu.endThumbnailDrag());

        this.signals.connect(this.actor, 'enter-event', (...args) => this.onEnter(...args));
        this.signals.connect(this.actor, 'leave-event', (...args) => this.onLeave(...args));
        this.signals.connect(this.button, 'button-release-event', (...args) => this.onCloseButtonRelease(...args));
        this.signals.connect(this.actor, 'button-release-event', (...args) => this.connectToWindow(...args));


        this.handleFavorite();
        // Update focused style
        this.onFocusWindowChange();
    }

    getDragActor() {
        return new Clutter.Clone({source: this.actor, width: this.actor.width, height: this.actor.height});
    }

    getDragActorSource() {
        return this.actor;
    }

    onEnter(a, e) {
        this.entered = true;

        this.actor.add_style_pseudo_class('selected');
        this.button.set_opacity(255);

        if (!e) return;

        if (e.get_related() === this.button) {
            return;
        }

        this.destroyOverlayPreview();
        if (!this.menu.draggedThumbnail) this.hoverPeek(this.state.settings.peekOpacity);
    }

    onLeave() {
        this.entered = false;
        this.stopClick = false;
        this.actor.remove_style_pseudo_class('selected');
        this.onFocusWindowChange();
        this.button.set_opacity(0);
    }

    setThumbnailDemandsAttention(attention) {
        //if (this.metaWindow === window) {
        if (attention) {
            if (this._needsAttention) {
                return;
            }
            this._needsAttention = true;
            this.actor.add_style_class_name('grouped-window-list-thumbnail-alert');
        } else {
            if (!this._needsAttention) {
                return;
            }
            this._needsAttention = false;
            this.actor.remove_style_class_name('grouped-window-list-thumbnail-alert');
        }
    }

    onFocusWindowChange() {
        if (this.willUnmount) return;
        if (this.isFocused
            && this.state.settings.highlightLastFocusedThumbnail
            && this.groupState.metaWindows.length > 1) {
            this.actor.add_style_pseudo_class('outlined');
        } else {
            this.isFocused = false;
            this.actor.remove_style_pseudo_class('outlined');
        }
    }

    handleFavorite() {
        if (!this.groupState) return;

        if (this.groupState.metaWindows && this.groupState.metaWindows.length > 0) {
            this.refreshThumbnail();
        }
    }

    handleCloseClick() {
        this.onLeave();
        this.stopClick = true;

        this.metaWindow.delete(global.get_current_time());
        if (!this.groupState.metaWindows || this.groupState.metaWindows.length <= 1) {
            this.groupState.trigger('hoverMenuClose');
        } else {
            this.groupState.trigger('checkShouldClose');
        }
    }

    onCloseButtonRelease(actor, event) {
        const button = event.get_button();
        if (button === 1 && actor === this.button) {
            this.handleCloseClick();
        }
    }

    connectToWindow(actor, event) {
        if (!this.metaWindow || !this.groupState.metaWindows || this.groupState.metaWindows.length === 0) {
            this.groupState.trigger('hoverMenuClose');
            return;
        }
        const button = typeof event === 'number' ? event : event.get_button();
        if (button === 1 && !this.stopClick) {
            Main.activateWindow(this.metaWindow, global.get_current_time());
            this.groupState.trigger('hoverMenuClose');
            this.onLeave();
        } else if (button === 2 && !this.stopClick) {
            this.handleCloseClick();
        }
        this.stopClick = false;
    }

    getThumbnail(thumbnailWidth, thumbnailHeight) {
        if (this.groupState.verticalThumbs || !this.state.settings.showThumbs) {
            this.thumbnailActor.hide();
            return null;
        } else if (this.thumbnailActor.realized) {
            this.thumbnailActor.show();
        }
        // Create our own thumbnail if it doesn't exist
        if (this.metaWindowActor) {
            this.disconnectSizeNotify();
        } else {
            this.metaWindowActor = this.metaWindow.get_compositor_private();
        }
        if (this.metaWindowActor && !this.metaWindowActor.is_finalized()) {
            this.signals.connect(this.metaWindow, 'unmanaging', () => this.disconnectSizeNotify());

            const texture = this.metaWindowActor.get_texture();
            if (texture == null) {
                return;
            }

            this.signals.connect(texture, 'size-changed', () => this.refreshThumbnail());

            let [width, height] = this.metaWindowActor.get_size();
            const scale = Math.min(1.0, thumbnailWidth / width, thumbnailHeight / height) * global.ui_scale;
            width = Math.round(width * scale);
            height = Math.round(height * scale);
            if (this.thumbnailActor.child == null || (this.thumbnailActor.child.name?.startsWith("TextureWindowClone"))) {
                if (this.thumbnailActor.child != null) {
                    this.thumbnailActor.child.destroy()
                }

                this.thumbnailActor.child = WindowUtils.getCloneOrContent(this.metaWindowActor, width, height);

                if (this.thumbnailActor.child.name?.startsWith("TextureWindowClone")) {
                    this.signals.connect(this.metaWindow, 'notify::minimized', () => this.refreshThumbnail());
                }
            } else {
                this.thumbnailActor.child.width = width;
                this.thumbnailActor.child.height = height;
                this.thumbnailActor.queue_relayout();

            }
        } else if (this.groupState.isFavoriteApp) {
            this.groupState.trigger('removeThumbnailFromMenu', this.metaWindow);
        }
    }

    disconnectSizeNotify(actor) {
        this.signals.disconnect('unmanaging', this.metaWindow);

        const texture = this.metaWindowActor.get_texture();
        if (texture) {
            this.signals.disconnect("size-changed", texture);
        }
        this.signals.disconnect("notify::minimized", this.metaWindow);
    }

    refreshThumbnail() {
        if (this.willUnmount
            || !this.groupState
            || !this.groupState.app
            || !this.groupState.metaWindows
            || !this.metaWindow) {
            return;
        }

        const monitor = this.state.trigger('getPanelMonitor');
        if (!monitor) return;

        if (!this.thumbnailActor || this.thumbnailActor.is_finalized()) return;

        const divider = 80 * global.ui_scale;
        let {thumbSize} = this.state.settings;

        if (monitor.height / global.ui_scale <= 1024) {
            thumbSize += 6;
        } else if (monitor.height / global.ui_scale <= 1200) {
            thumbSize += 3;
        }

        let thumbnailWidth = Math.floor((monitor.width / divider) * thumbSize);
        let thumbnailHeight = Math.floor((monitor.height / divider) * thumbSize);

        this.thumbnailActor.width = thumbnailWidth * global.ui_scale;
        this.container.style = `width: ${Math.floor(thumbnailWidth - 16)}px;`;

        if (this.state.settings.verticalThumbs && !this.groupState.verticalThumbs && !this.state.settings.showThumbs) {
            this.thumbnailActor.height = 0;
        } else {
            this.thumbnailActor.height = thumbnailHeight * global.ui_scale;
        }

        this.labelContainer.child.text = this.metaWindow.title || '';

        if (this.get_thumb_id > 0) {
            Mainloop.source_remove(this.get_thumb_id);
        }

        this.get_thumb_id = Mainloop.timeout_add(0, () => {
            this.get_thumb_id = 0;
            this.getThumbnail(thumbnailWidth, thumbnailHeight);
            return false;
        });
    }

    hoverPeek(opacity) {
        if (!this.state.settings.enablePeek
            || this.state.scrollActive
            || (this.metaWindowActor && this.metaWindowActor.is_finalized())) {
            return;
        }
        if (!this.metaWindowActor) {
            this.metaWindowActor = this.metaWindow.get_compositor_private();
        }
        if (!this.metaWindowActor) {
            return;
        }

        const preview = WindowUtils.getCloneOrContent(this.metaWindowActor);
        if (!preview) {
            return;
        }
        preview.opacity = 0;
        this.state.set({ lastOverlayPreview: preview });

        let [x, y] = this.metaWindowActor.get_position();
        let [width, height] = this.metaWindowActor.get_size();
        this.state.lastOverlayPreview.set_position(x, y);
        this.state.lastOverlayPreview.set_size(width, height);
        Main.switcherGroup.add_child(this.state.lastOverlayPreview);
        Main.switcherGroup.set_child_above_sibling(this.state.lastOverlayPreview, null);
        setOpacity(this.state.settings.peekTimeIn, this.state.lastOverlayPreview, opacity);
    }

    destroyOverlayPreview() {
        if (!this.state.lastOverlayPreview) return;

        if (this.state.settings.peekTimeOut) {
            const currOverlayPreview = this.state.lastOverlayPreview;
            setOpacity(
                this.state.settings.peekTimeOut,
                currOverlayPreview,
                0,
                () => this._destroyOverlayPreview(currOverlayPreview)
            );
        } else {
            this._destroyOverlayPreview(this.state.lastOverlayPreview);
        }
    }

    _destroyOverlayPreview(overlayPreview) {
        Main.switcherGroup.remove_child(overlayPreview);
        overlayPreview.destroy();

        if(overlayPreview === this.state.lastOverlayPreview) {
            this.state.set({lastOverlayPreview: null});
        }
    }

    destroy() {
        this.willUnmount = true;
        if (!this.groupState) return;
        if (this.menu.draggedThumbnail === this) this.menu.endThumbnailDrag();

        if (this.get_thumb_id > 0) {
            Mainloop.source_remove(this.get_thumb_id);
            this.get_thumb_id = 0;
        }

        this.state.disconnect(this.stateConnectId);
        this.groupState.disconnect(this.connectId);
        this.signals.disconnectAllSignals();
        this.container.destroy();
        this.bin.destroy();
        this.actor.destroy();
        unref(this, RESERVE_KEYS);
    }
}

var AppThumbnailHoverMenu = class AppThumbnailHoverMenu extends PopupMenu.PopupMenu {
    _init(state, groupState) {
        super._init.call(this, groupState.trigger('getActor'), state.orientation, 0.5);
        this.state = state;
        this.groupState = groupState;
        this.shouldClose = true;
        this.isOpen = false;
        this._timeouts = new Set();
        this.setCustomStyleClass("grouped-window-list-thumbnail-menu");

        this.connectId = this.groupState.connect({
            hoverMenuClose: () => {
                this.shouldClose = true;
                this.groupState.set({thumbnailMenuEntered: false});
                this.close();
            },
            checkShouldClose: () => {
                // This is called after a close button is clicked. When the menu size changes, it can leave the cursor
                // outside the menu bounds, and no leave event will be able to correct this situation where the menu is
                // dangling open and only closable upon hovering over it again. This checks if the cursor is hovering
                // over the menu and closes it if not.
                this._queueTimeout(() => {
                    let [x, y, mask] = global.get_pointer();
                    const draggedOverActor = global.stage.get_actor_at_pos(Clutter.PickMode.ALL, x, y);
                    const parent = draggedOverActor ? draggedOverActor.get_parent() : null;
                    if (!(parent instanceof St.Widget)) {
                        this.close(true);
                    }
                }, 500);
            },
            addThumbnailToMenu: (win) => {
                if (this.isOpen) {
                    this.addThumbnail(win);
                    return;
                }

                this.queuedWindows.push(win);
            },
            removeThumbnailFromMenu: (win) => {
                let index = this.appThumbnails.findIndex( item => item.metaWindow === win);
                if (index > -1) {
                    this.appThumbnails[index].destroy();
                    this.appThumbnails[index] = undefined;
                    this.appThumbnails.splice(index, 1);
                }
                index = this.queuedWindows.indexOf(win);
                if (index > -1) this.queuedWindows.splice(index, 1);
            },
            verticalThumbs: () => {
                // Preserve the menu's open state after refreshing
                const {isOpen} = this;
                this.setVerticalSetting();
                if (isOpen) this.open(true);
            },
            fileDrag: ({fileDrag}) => {
                if (fileDrag) {
                    // When a drag operation from another app is started, no events fire, so we have to grab the
                    // cursor, find the actor by coordinates, and then look up the thumbnail actor. Do this on a
                    // 50ms loop until the menu closes so we continue getting data in the absence of events.
                    this.interval = setInterval(() => {
                        let [x, y, mask] = global.get_pointer();
                        const draggedOverActor = global.stage.get_actor_at_pos(Clutter.PickMode.ALL, x, y);
                        if (draggedOverActor instanceof Meta.ShapedTexture) {
                            this.groupState.set({fileDrag: false});
                            this.close(true);
                            return;
                        }
                        for (const thumbnail of this.appThumbnails) {
                            if (thumbnail.thumbnailActor === draggedOverActor) {
                                Main.activateWindow(thumbnail.metaWindow, global.get_current_time());
                                break;
                            }
                        }
                    }, 50);
                } else if (this.interval) {
                    clearInterval(this.interval);
                }
            }
        });

        this.thumbnailBox = new St.BoxLayout({vertical: true});
        this.scrollView = new St.ScrollView({reactive: true});
        this.scrollView.set_policy(St.PolicyType.NEVER, St.PolicyType.AUTOMATIC);
        this.scrollView.set_mouse_scrolling(false);
        this.scrollView.set_clip_to_allocation(true);
        this.scrollView.add_actor(this.thumbnailBox);
        this.box.add_actor(this.scrollView);
        this._signals.connect(this.scrollView, 'scroll-event',
            (actor, event) => this.onScroll(event));

        for (const bar of [this.scrollView.get_hscroll_bar(), this.scrollView.get_vscroll_bar()]) {
            const adjustment = bar.get_adjustment();
            this._signals.connect(adjustment, 'notify::upper', () => this.updateScrollPolicy());
            this._signals.connect(adjustment, 'notify::page-size', () => this.updateScrollPolicy());
        }

        // Not the menu itself: PopupMenuBase would treat it as a nested menu and recurse.
        this.scrollView._delegate = {
            handleDragOver: (...args) => this.handleDragOver(...args),
            acceptDrop: (...args) => this.acceptDrop(...args)
        };
        this.draggedThumbnail = null;
        this.dropMarker = null;
        this.appThumbnails = [];
        this.queuedWindows = [];
        this.fullyRefreshThumbnails();
    }

    beginThumbnailDrag(thumbnail) {
        this.draggedThumbnail = thumbnail;
        this.shouldClose = false;
        for (const item of this.appThumbnails) item.destroyOverlayPreview();
        this.dropMarker = new St.Widget({
            style: `background-color: ${thumbnail.actor.get_theme_node().get_foreground_color().to_string()};`,
            reactive: false
        });
        Main.uiGroup.add_actor(this.dropMarker);
        this.dropMarker.hide();
    }

    endThumbnailDrag() {
        this.draggedThumbnail = null;
        if (this.dropMarker) {
            this.dropMarker.destroy();
            this.dropMarker = null;
        }
        if (this.willUnmount) return;
        const [x, y] = global.get_pointer();
        const actor = global.stage.get_actor_at_pos(Clutter.PickMode.ALL, x, y);
        if (actor && this.actor.contains(actor)) {
            this.onMenuEnter(this.actor);
        } else {
            this.onMenuLeave(this.actor);
        }
    }

    // Return an insertion slot in the current visual order. For horizontal
    // menus, logical order runs right-to-left when the UI is RTL.
    getDropPosition(source, x, y) {
        if (source !== this.draggedThumbnail || !this.appThumbnails.includes(source)
            || x < 0 || y < 0 || x > this.scrollView.width || y > this.scrollView.height) {
            return null;
        }
        const vertical = this.thumbnailBox.vertical;
        const rtl = !vertical && this.thumbnailBox.get_text_direction() === St.TextDirection.RTL;
        for (let i = 0; i < this.appThumbnails.length; i++) {
            const actor = this.appThumbnails[i].actor;
            const [stageX, stageY] = actor.get_transformed_position();
            const [width, height] = actor.get_transformed_size();
            const [ok, midpointX, midpointY] = this.scrollView.transform_stage_point(
                stageX + width / 2, stageY + height / 2);
            if (!ok) return null;
            const midpoint = vertical ? midpointY : midpointX;
            if (vertical ? y < midpoint : (rtl ? x > midpoint : x < midpoint)) {
                return i;
            }
        }
        return this.appThumbnails.length;
    }

    handleDragOver(source, actor, x, y, time) {
        const position = this.getDropPosition(source, x, y);
        if (position === null) {
            if (this.dropMarker) this.dropMarker.hide();
            return DND.DragMotionResult.NO_DROP;
        }
        const last = position === this.appThumbnails.length;
        const target = this.appThumbnails[last ? position - 1 : position].actor;
        const [targetX, targetY] = target.get_transformed_position();
        const [width, height] = target.get_transformed_size();
        const thickness = 2 * global.ui_scale;
        const [viewX, viewY] = this.scrollView.get_transformed_position();
        const [viewWidth, viewHeight] = this.scrollView.get_transformed_size();
        const clamp = (value, start, size) => Math.max(start, Math.min(value, start + size - thickness));
        if (this.thumbnailBox.vertical) {
            const left = Math.max(targetX, viewX);
            this.dropMarker.set_position(left,
                clamp(targetY + (last ? height : 0) - thickness / 2, viewY, viewHeight));
            this.dropMarker.set_size(Math.max(0, Math.min(targetX + width, viewX + viewWidth) - left), thickness);
        } else {
            const rtl = this.thumbnailBox.get_text_direction() === St.TextDirection.RTL;
            const top = Math.max(targetY, viewY);
            this.dropMarker.set_position(
                clamp(targetX + (last !== rtl ? width : 0) - thickness / 2, viewX, viewWidth), top);
            this.dropMarker.set_size(thickness, Math.max(0, Math.min(targetY + height, viewY + viewHeight) - top));
        }
        this.dropMarker.show();
        return DND.DragMotionResult.MOVE_DROP;
    }

    acceptDrop(source, actor, x, y, time) {
        let position = this.getDropPosition(source, x, y);
        if (position === null) return false;
        const oldPosition = this.appThumbnails.indexOf(source);
        if (position > oldPosition) position--;
        if (position === oldPosition) return true;
        this.appThumbnails.splice(oldPosition, 1);
        this.appThumbnails.splice(position, 0, source);
        // Remember manual order for this group, including across thumbnail
        // rebuilds. Windows which have not been displayed yet stay at the end.
        const windows = this.appThumbnails.map(thumbnail => thumbnail.metaWindow);
        this.groupState.set({
            manualWindowOrder: true,
            metaWindows: windows.concat(this.groupState.metaWindows.filter(win => !windows.includes(win)))
        });
        this.updateThumbnails();
        return true;
    }

    // St reserves room for an AUTOMATIC scrollbar even when it is hidden, which leaves an
    // empty strip next to the thumbnails. Only ask for the scrollbar once they overflow.
    updateScrollPolicy() {
        const vertical = this.thumbnailBox.vertical;
        const adjustment = (vertical ? this.scrollView.get_vscroll_bar()
            : this.scrollView.get_hscroll_bar()).get_adjustment();
        const overflow = adjustment.upper > adjustment.page_size + 1 ? St.PolicyType.ALWAYS
            : St.PolicyType.EXTERNAL;
        this.scrollView.set_policy(vertical ? St.PolicyType.NEVER : overflow,
            vertical ? overflow : St.PolicyType.NEVER);
    }

    onScroll(event) {
        const bar = this.thumbnailBox.vertical
            ? this.scrollView.get_vscroll_bar() : this.scrollView.get_hscroll_bar();
        const adjustment = bar.get_adjustment();
        const maximum = Math.max(adjustment.lower, adjustment.upper - adjustment.page_size);
        if (maximum <= adjustment.lower) return Clutter.EVENT_PROPAGATE;

        let delta;
        switch (event.get_scroll_direction()) {
            case Clutter.ScrollDirection.UP:
            case Clutter.ScrollDirection.LEFT:
                delta = -1;
                break;
            case Clutter.ScrollDirection.DOWN:
            case Clutter.ScrollDirection.RIGHT:
                delta = 1;
                break;
            case Clutter.ScrollDirection.SMOOTH: {
                const [dx, dy] = event.get_scroll_delta();
                delta = Math.abs(dy) >= Math.abs(dx) ? dy : dx;
                break;
            }
            default:
                return Clutter.EVENT_PROPAGATE;
        }
        for (const thumbnail of this.appThumbnails) thumbnail.destroyOverlayPreview();
        adjustment.value = Math.max(adjustment.lower,
            Math.min(maximum, adjustment.value + delta * 48 * global.ui_scale));
        return Clutter.EVENT_STOP;
    }

    ensureThumbnailVisible(thumbnail) {
        const vertical = this.thumbnailBox.vertical;
        const bar = vertical ? this.scrollView.get_vscroll_bar() : this.scrollView.get_hscroll_bar();
        const adjustment = bar.get_adjustment();
        const start = vertical ? thumbnail.actor.y : thumbnail.actor.x;
        const end = start + (vertical ? thumbnail.actor.height : thumbnail.actor.width);
        let value = adjustment.value;
        if (start < value) value = start;
        else if (end > value + adjustment.page_size) value = end - adjustment.page_size;
        adjustment.value = Math.max(adjustment.lower,
            Math.min(value, Math.max(adjustment.lower, adjustment.upper - adjustment.page_size)));
    }

    _queueTimeout(callback, delay) {
        const id = setTimeout(() => {
            this._timeouts.delete(id);
            if (!this.willUnmount) callback();
        }, delay);
        this._timeouts.add(id);
    }

    addQueuedThumbnails() {
        if (this.queuedWindows.length === 0) return;
        this.queuedWindows.forEach( win => this.addThumbnail(win));
        this.queuedWindows = [];
    }

    onButtonPress() {
        if (this.draggedThumbnail) return;
        if (this.state.settings.onClickThumbs && this.thumbnailBox.get_children().length > 1) {
            return;
        }
        this.shouldClose = true;
        this._queueTimeout(() => this.close(), this.state.settings.thumbTimeout);
    }

    onMenuEnter(actor) {
        if (this.state.panelEditMode ||
            (!this.isOpen && this.state.settings.onClickThumbs) ||
            this.state.menuOpen) {
            return false;
        }

        this.shouldClose = false;

        let timeout;
        if (this.state.thumbnailMenuOpen) {
            timeout = 50;
        } else {
            timeout = this.state.settings.thumbTimeout;
        }

        this.addQueuedThumbnails();

        if (actor != null) {
            this.groupState.set({thumbnailMenuEntered: this.isOpen});
        }

        this._queueTimeout(() => this.open(), timeout);
    }

    onMenuLeave(actor) {
        if (this.draggedThumbnail) return false;
        if (this.state.menuOpen || this.state.panelEditMode) {
            return false;
        }

        this.shouldClose = true;

        if (actor != null) {
            this.groupState.set({thumbnailMenuEntered: false});
        }

        this._queueTimeout(() => this.close(), 50);
    }

    onKeyRelease(actor, event) {
        const symbol = event.get_key_symbol();
        if (this.isOpen && (symbol === Clutter.KEY_Super_L || symbol === Clutter.KEY_Super_R)) {
            // Close this menu, if opened by super + #
            this.close(true);
        }
        return true;
    }

    open (force) {
        if (!force && (!this.actor
          || this.willUnmount
          || this.isOpen
          || (this.shouldClose && !this.state.settings.onClickThumbs))) {
            return;
        }
        if (!this.groupState.metaWindows || this.groupState.metaWindows.length === 0) {
            this.groupState.tooltip.set_text(this.groupState.appName);
            this.groupState.tooltip.show();
        } else {
            if (force || this.state.settings.onClickThumbs) this.addQueuedThumbnails();
            this.state.set({thumbnailMenuOpen: true});
            super.open(this.state.settings.animateThumbs);
        }
    }

    close (force) {
        if (this.draggedThumbnail && !this.willUnmount) return;
        if (!force && (!this.shouldClose
            || (!this.shouldClose && this.state.settings.onClickThumbs))
            || !this.groupState
            || !this.groupState.tooltip) {
            return;
        }
        if ((!this.groupState.metaWindows || this.groupState.metaWindows.length === 0)
            && !this.groupState.tooltip._tooltip.is_finalized()) {
            this.groupState.tooltip.set_text('');
            this.groupState.tooltip.hide();
        }
        if (this.isOpen) {
            this.state.set({thumbnailMenuOpen: false});
            if (!this.actor.is_finalized()) super.close(this.state.settings.animateThumbs);
        }
        for (let i = 0; i < this.appThumbnails.length; i++) {
            this.appThumbnails[i].destroyOverlayPreview();
        }

        if (this.groupState.fileDrag) {
            this.groupState.set({fileDrag: false});
        }
    }

    onKeyPress(actor, e) {
        const {orientation} = this.state;
        const {vertical} = this.thumbnailBox;

        const symbol = e.get_key_symbol();
        let i = this.appThumbnails.findIndex( item => item.entered === true );
        const entered = i > -1;
        if (!entered) {
            i = this.appThumbnails.findIndex( thumbnail => thumbnail.isFocused );
            if (i === -1) {
                i = 0;
            }
        }
        let args;
        let closeArg;
        if (orientation === St.Side.TOP) {
            closeArg = Clutter.KEY_Up;
            args = [Clutter.KEY_Left, Clutter.KEY_Right];
        } else if (orientation === St.Side.BOTTOM) {
            closeArg = Clutter.KEY_Down;
            args = [Clutter.KEY_Right, Clutter.KEY_Left];
        } else if (orientation === St.Side.LEFT) {
            closeArg = Clutter.KEY_Left;
            args = [Clutter.KEY_Up, Clutter.KEY_Down];
        } else if (orientation === St.Side.RIGHT) {
            closeArg = Clutter.KEY_Right;
            args = [Clutter.KEY_Down, Clutter.KEY_Up];
        }

        // Panel is oriented horizontally, but the menu is vertical
        if (vertical && (orientation === St.Side.TOP || orientation === St.Side.BOTTOM)) {
            args = [Clutter.KEY_Down, Clutter.KEY_Up];
        }

        let index;
        if (symbol === args[0]) {
            if (!entered) {
                index = i;
            } else if (this.appThumbnails[i + 1] !== undefined) {
                index = i + 1;
            } else {
                index = 0;
            }
        } else if (symbol === args[1]) {
            if (!entered) {
                index = i;
            } else if (this.appThumbnails[i - 1] !== undefined) {
                index = i - 1;
            } else {
                index = this.appThumbnails.length - 1;
            }
        } else if ((symbol === Clutter.KEY_Return || symbol === Clutter.KEY_KP_Enter) && entered) {
            this.appThumbnails[i].connectToWindow(null, 1);
        } else if (symbol === closeArg) {
            this.appThumbnails[i].onLeave();
            this.close(true);
        } else return;

        if (this.appThumbnails[index] !== undefined) {
            this.appThumbnails[i].onLeave();
            this.ensureThumbnailVisible(this.appThumbnails[index]);
            this.appThumbnails[index].onEnter();
            if (this.appThumbnails[i].isFocused) {
                this.appThumbnails[i].onFocusWindowChange();
            }
        }
    }

    fullyRefreshThumbnails() {
        if (this.appThumbnails.length > 0) {
            this.destroyThumbnails();
        }
        this.addWindowThumbnails(this.groupState.metaWindows);
    }

    destroyThumbnails() {
        for (const thumbnail of this.appThumbnails) {
            thumbnail.destroy();
        }
        this.appThumbnails = [];
    }

    updateThumbnails(exceptIndex) {
        for (let i = 0; i < this.appThumbnails.length; i++) {
            this.appThumbnails[i].index = i;
            if (i !== exceptIndex) {
                this.appThumbnails[i].refreshThumbnail();
                this.thumbnailBox.set_child_at_index(this.appThumbnails[i].actor, i);
            }
        }
    }

    addThumbnail(metaWindow) {
        if (this.state.settings.sortThumbs && !this.groupState.manualWindowOrder && !this.draggedThumbnail) {
            this.appThumbnails.sort(function(a, b) {
                if (!a.metaWindow || !b.metaWindow) {
                    return -1;
                }
                return b.metaWindow.user_time - a.metaWindow.user_time;
            });
        }
        const refThumb = this.appThumbnails.findIndex( thumbnail => thumbnail.metaWindow === metaWindow );
        if (!this.appThumbnails[refThumb] && refThumb === -1) {
            const thumbnail = new WindowThumbnail({
                menu: this,
                state: this.state,
                groupState: this.groupState,
                metaWindow: metaWindow,
                index: this.appThumbnails.length // correct index before actual push
            });
            this.appThumbnails.push(thumbnail);
            this.thumbnailBox.insert_actor(thumbnail.actor, -1);
            // Refresh thumbnail indices and visual order after adding a window.
            this.updateThumbnails(thumbnail.index);
        } else if (this.appThumbnails[refThumb]) {
            this.appThumbnails[refThumb].index = refThumb;
            this.appThumbnails[refThumb].metaWindow = metaWindow;
            this.appThumbnails[refThumb].refreshThumbnail();
            this.thumbnailBox.set_child_at_index(this.appThumbnails[refThumb].actor, refThumb);
        }
    }

    addWindowThumbnails() {
        if (this.willUnmount || !this.thumbnailBox || !this.appThumbnails || !this.groupState || !this.groupState.metaWindows) {
            return;
        }

        for (let i = 0, len = this.groupState.metaWindows.length; i < len; i++) {
            this.addThumbnail(this.groupState.metaWindows[i]);
        }
    }

    setVerticalSetting() {
        if (this.state.orientation === St.Side.TOP || this.state.orientation === St.Side.BOTTOM) {
            this.thumbnailBox.vertical = this.groupState.verticalThumbs || this.state.settings.verticalThumbs;
        } else {
            this.thumbnailBox.vertical = true;
        }

        this.updateScrollPolicy();

        // Do a full refresh if thumbnails don't exist - this happens when the thumbnail menu
        // initializes vertically from lack of calculated space, or thumbnails are disabled.
        if (!this.appThumbnails[0] || !this.appThumbnails[0].thumbnailActor.child) {
            this.fullyRefreshThumbnails();
        } else {
            this.updateThumbnailSize();
        }
    }

    updateThumbnailSize() {
        for (let i = 0; i < this.appThumbnails.length; i++) {
            if (this.appThumbnails[i]) {
                this.appThumbnails[i].refreshThumbnail();
            }
        }
    }

    destroy() {
        this.willUnmount = true;
        if (!this.thumbnailBox) return;
        this.endThumbnailDrag();

        if (this.isOpen) this.close(true);

        for (const id of this._timeouts) clearTimeout(id);
        this._timeouts.clear();
        if (this.interval) {
            clearInterval(this.interval);
            this.interval = 0;
        }
        this.destroyThumbnails();
        this.removeAll();
        super.destroy();
        this.groupState.disconnect(this.connectId);
        unref(this, RESERVE_KEYS);
    }
}

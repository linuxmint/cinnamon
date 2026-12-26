const Applet = imports.ui.applet;
const Lang = imports.lang;
const Main = imports.ui.main;
const Gtk = imports.gi.Gtk;
const Gio = imports.gi.Gio;
const PopupMenu = imports.ui.popupMenu;
const St = imports.gi.St;
const Mainloop = imports.mainloop;
const Urgency = imports.ui.messageTray.Urgency;
const MessageTray = imports.ui.messageTray;
const NotificationDestroyedReason = imports.ui.messageTray.NotificationDestroyedReason;
const Settings = imports.ui.settings;
const Gettext = imports.gettext.domain("cinnamon-applets");
const Util = imports.misc.util;
const SignalManager = imports.misc.signalManager;

const PANEL_EDIT_MODE_KEY = "panel-edit-mode";

// A hidden row costs no style, layout or paint, so opening the menu costs one page
// instead of the whole list. A page is taller than any screen.
const ROWS_PER_PAGE = 40;

class CinnamonNotificationsApplet extends Applet.TextIconApplet {
    constructor(metadata, orientation, panel_height, instanceId) {
        super(orientation, panel_height, instanceId);

        this.setAllowedLayout(Applet.AllowedLayout.BOTH);

        // Settings
        this.settings = new Settings.AppletSettings(this, metadata.uuid, instanceId);
        this._interfaceSettings = new Gio.Settings({schema_id: 'org.cinnamon.desktop.interface'});
        this.settings.bind("ignoreTransientNotifications", "ignoreTransientNotifications");
        this.settings.bind("showEmptyTray", "showEmptyTray", this._show_hide_tray);
        this.settings.bind("keyOpen", "keyOpen", this._setKeybinding);
        this.settings.bind("keyClear", "keyClear", this._setKeybinding);
        this.settings.bind("showNotificationCount", "showNotificationCount", this.update_list);
        this.settings.bind("showNewestFirst", "showNewestFirst", this.update_list);
        this._setKeybinding();

        // Layout
        this._orientation = orientation;
        this.menuManager = new PopupMenu.PopupMenuManager(this);
        this.menu = new Applet.AppletPopupMenu(this, orientation);
        this.menuManager.addMenu(this.menu);

        // Lists
        this.notifications = [];    // The list of notifications, in order from oldest to newest.
        this._visibleRows = ROWS_PER_PAGE;
        this._nextPageId = 0;

        // Events
        this.signals = new SignalManager.SignalManager(null);
        this.signals.connect(Main.messageTray, 'notify-applet-update', this._notification_added.bind(this));
        this.signals.connect(global.settings, 'changed::' + PANEL_EDIT_MODE_KEY, this._on_panel_edit_mode_changed.bind(this));

        // States
        this._blinking = false;
        this._blink_toggle = false;
        this._blinkTimeoutId = 0;

        this._display();
    }

    _setKeybinding() {
        Main.keybindingManager.addXletHotKey(this, "notification-open", this.keyOpen, Lang.bind(this, this._openMenu));
        Main.keybindingManager.addXletHotKey(this, "notification-clear", this.keyClear, Lang.bind(this, this._clear_all));
    }

    // Idempotent: three call sites can each get here first.
    _disconnectNotificationSignals(notification) {
        if (notification._appletScrollId) {
            notification.disconnect(notification._appletScrollId);
            notification._appletScrollId = 0;
        }
        if (notification._appletDestroyId) {
            notification.disconnect(notification._appletDestroyId);
            notification._appletDestroyId = 0;
        }
    }

    on_applet_removed_from_panel () {
        this._stop_blinking();
        if (this._nextPageId > 0) {
            Mainloop.source_remove(this._nextPageId);
            this._nextPageId = 0;
        }
        Main.keybindingManager.removeXletHotKey(this, "notification-open");
        Main.keybindingManager.removeXletHotKey(this, "notification-clear");

        MessageTray.extensionsHandlingNotifications--;
        if (MessageTray.extensionsHandlingNotifications === 0) {
            this._clear_all();
        }

        // Whatever is still listed keeps its handlers otherwise, and the applet with them.
        for (let n of this.notifications)
            this._disconnectNotificationSignals(n);

        this.signals.disconnectAllSignals();
        this.settings.finalize();
        this._crit_icon.destroy();
        this._alt_crit_icon.destroy();

        // Otherwise every reload leaks another menu, still drawable above a dead applet.
        this.menuManager.removeMenu(this.menu);
        this.menu.destroy();
    }

    _openMenu() {
        this._update_timestamp();
        this.menu.toggle();
    }

    _display() {
        // Always start the applet empty, void of any notifications.
        this.set_applet_icon_symbolic_name("empty-notif");
        this.set_applet_tooltip(_("Notifications"));

        // Setup the notification container.
        this._maincontainer = new St.BoxLayout({name: 'traycontainer', vertical: true});
        this._notificationbin = new St.BoxLayout({vertical:true});

        // Setup the tray icon.
        this.menu_label = new PopupMenu.PopupMenuItem(stringify(this.notifications.length));
        this.menu_label.actor.reactive = false;
        this.menu_label.actor.can_focus = false;
        this.menu_label.label.add_style_class_name('popup-subtitle-menu-item');

        this.clear_separator = new PopupMenu.PopupSeparatorMenuItem();

        this.clear_action = new PopupMenu.PopupMenuItem(_("Clear notifications"));
        this.clear_action.connect('activate', Lang.bind(this, this._clear_all));
        this.clear_action.actor.hide();

        this.menu.addMenuItem(this.clear_action);
        this.menu.addMenuItem(this.clear_separator);
        this.menu.addMenuItem(this.menu_label);
        this.menu.addActor(this._maincontainer);
       
        this.scrollview = new St.ScrollView({ x_fill: true, y_fill: true, y_align: St.Align.START, style_class: "vfade"});
        this._maincontainer.add(this.scrollview);
        this.scrollview.add_actor(this._notificationbin);
        this.scrollview.set_policy(St.PolicyType.NEVER, St.PolicyType.AUTOMATIC);
        this.scrollview.set_clip_to_allocation(true);

        let vscroll = this.scrollview.get_vscroll_bar();
        vscroll.connect('scroll-start', Lang.bind(this, function() {
            this.menu.passEvents = true;
        }));
        vscroll.connect('scroll-stop', Lang.bind(this, function() {
            this.menu.passEvents = false;
        }));

        // Show the next page of rows when the scroll position gets near the end. 'changed'
        // covers a screen that one page does not fill.
        let adjustment = vscroll.adjustment;
        adjustment.connect('notify::value', () => this._queueNextPage());
        adjustment.connect('changed', () => this._queueNextPage());
        this.menu.connect('menu-animated-closed', () => {
            this._visibleRows = ROWS_PER_PAGE;
            this._paginate();
            // A position past the first page would load the next one on reopen.
            adjustment.value = 0;
        });
        // The tray takes a row out of the list to show it as a banner.
        this._notificationbin.connect('actor-removed', (bin, actor) => actor.show());

        // Alternative tray icons.
        this._crit_icon = new St.Icon({icon_name: 'critical-notif', icon_type: St.IconType.SYMBOLIC, reactive: true, track_hover: true, style_class: 'system-status-icon' });
        this._alt_crit_icon = new St.Icon({icon_name: 'alt-critical-notif', icon_type: St.IconType.SYMBOLIC, reactive: true, track_hover: true, style_class: 'system-status-icon' });

        this._on_panel_edit_mode_changed();

        this.settingsMenuItem = this.menu.addSettingsAction(_("Notification Settings"), 'notifications');
    }

    _arrangeDisplay() {
        // Remove menu actors so we can put them back in a different order according to orientation.
        this.menu.box.remove_all_children();
        
        if (this._orientation == St.Side.BOTTOM) {
            this.menu.addActor(this.menu_label.actor);
            this.menu.addActor(this._maincontainer);
            this.menu.addActor(this.clear_separator.actor);
            this.menu.addActor(this.clear_action.actor);
        } else {
            this.menu.addActor(this.clear_action.actor);
            this.menu.addActor(this.clear_separator.actor);
            this.menu.addActor(this.menu_label.actor);
            this.menu.addActor(this._maincontainer);
        }

        this.menu.addActor(this.settingsMenuItem.actor);
    }

    _notification_added (mtray, notification) { // Notification event handler.
        // Ignore transient notifications?
        if (this.ignoreTransientNotifications && notification.isTransient) {
            notification.destroy();
            return;
        }

        // The tray hands a notification back after hiding its banner even if it was
        // destroyed meanwhile, and the actor is gone by then.
        if (notification._destroyed) {
            let destroyed_index = this.notifications.indexOf(notification);
            if (destroyed_index != -1) {
                this.notifications.splice(destroyed_index, 1);
                this.update_list();
            }
            return;
        }

        notification.actor.unparent();
        let existing_index = this.notifications.indexOf(notification);
        if (existing_index != -1) { // This notification is already listed.
            notification._inNotificationBin = true;
            global.reparentActor(notification.actor, this._notificationbin);
            notification._timeLabel.show();
            this.update_list();
            return;
        }
        // Add notification to list.
        notification._inNotificationBin = true;
        this.notifications.push(notification);
        // Steal the notification panel. Style before parenting: St skips the restyle
        // for an unmapped actor.
        notification.actor.add_style_class_name('notification-applet-padding');
        // Insert where it belongs rather than appending and reordering after.
        if (this.showNewestFirst)
            this._notificationbin.insert_child_at_index(notification.actor, 0);
        else
            this._notificationbin.add(notification.actor);
        notification.actor._parent_container = this._notificationbin;
        // Register for destruction.
        // Ids kept on the notification: one that outlives this applet would otherwise keep a
        // closure holding the applet alive.
        notification._appletScrollId = notification.connect('scrolling-changed',
            (notif, scrolling) => { this.menu.passEvents = scrolling });
        notification._appletDestroyId = notification.connect('destroy', () => {
            this._disconnectNotificationSignals(notification);
            let i = this.notifications.indexOf(notification);
            if (i != -1)
                this.notifications.splice(i, 1);
            this.update_list();
        });
        notification._timeLabel.show();

        this.update_list();
    }

    update_list () {
        try {
            let count = this.notifications.length;
            if (count > 0) {    // There are notifications.
                this.actor.show();
                this.clear_action.actor.show();
                this.set_applet_label(count.toString());
                this._reorderNotifications();
                this._paginate();
                // Find max urgency and derive list icon.
                let max_urgency = -1;
                for (let i = 0; i < count; i++) {
                    let cur_urgency = this.notifications[i].urgency;
                    if (cur_urgency > max_urgency)
                        max_urgency = cur_urgency;
                }
                switch (max_urgency) {
                    case Urgency.LOW:
                        this._stop_blinking();
                        this.set_applet_icon_symbolic_name("low-notif");
                        break;
                    case Urgency.NORMAL:
                    case Urgency.HIGH:
                        this._stop_blinking();
                        this.set_applet_icon_symbolic_name("normal-notif");
                        break;
                    case Urgency.CRITICAL:
                        if (!this._blinking && this._blinkTimeoutId === 0) {
                            this._blinking = true;
                            this.critical_blink();
                        }
                        break;
                }
            } else {    // There are no notifications.
                this._stop_blinking();
                this.set_applet_label('');
                this.set_applet_icon_symbolic_name("empty-notif");
                this.clear_action.actor.hide();
                if (!this.showEmptyTray) {
                    this.actor.hide();
                }
            }

            if (!this.showNotificationCount) {  // Don't show notification count
                this.set_applet_label('');
                // this.clear_action.actor.hide();
            }
            this.menu_label.label.set_text(stringify(count));
            this._notificationbin.queue_relayout();
        }
        catch (e) {
            global.logError(e);
        }
    }

    _clear_all() {
        // Iterate a snapshot: destroy() splices this.notifications from its own handler.
        let list = this.notifications;
        let count = list.length;
        this.notifications = [];
        if (count > 0) {
            // Coalesce the first-child/last-child churn; each one restyles a subtree.
            this._notificationbin.freeze_notify();
            try {
                for (let i = count - 1; i >= 0; i--) {
                    // Unmap before destroying: tearing down an unmapped subtree skips
                    // the style work. Not ours while the tray shows it as a banner.
                    if (list[i].actor.get_parent() === this._notificationbin)
                        this._notificationbin.remove_actor(list[i].actor);
                    list[i].destroy(NotificationDestroyedReason.DISMISSED);
                }
            } finally {
                this._notificationbin.thaw_notify();
                // If a destroy() threw, keep tracking whatever survived so a
                // second clear can finish the job. Normally there are none.
                let survivors = list.filter(n => !n._destroyed);
                if (survivors.length > 0)
                    this.notifications = survivors.concat(this.notifications);
            }
        }
        this.update_list();
    }

    _reorderNotifications() {
        let bin = this._notificationbin;
        let count = this.notifications.length;
        let idx = this.showNewestFirst ? count - 1 : 0;
        let step = this.showNewestFirst ? -1 : 1;

        // If everything is already in the wanted order, drop what we no longer track
        // and skip the moves. That covers arrivals and dismissals, nearly every call.
        let child = bin.get_first_child();
        let extras = [];
        let ordered = true;
        for (let i = 0, j = idx; i < count; i++, j += step) {
            let want = this.notifications[j].actor;
            while (child !== null && child !== want) {
                extras.push(child);
                child = child.get_next_sibling();
            }
            if (child === null) {
                ordered = false;
                break;
            }
            child = child.get_next_sibling();
        }
        if (ordered) {
            while (child !== null) {
                extras.push(child);
                child = child.get_next_sibling();
            }
            for (let i = 0; i < extras.length; i++)
                bin.remove_child(extras[i]);
            return;
        }

        // Moving never unparents, so St skips the subtree restyle a re-add would cost.
        // Count what is placed: a notification the tray has taken has no actor here.
        let placed = 0;
        for (let i = 0; i < count; i++, idx += step) {
            let actor = this.notifications[idx].actor;
            let parent = actor.get_parent();
            if (parent === bin)
                bin.set_child_at_index(actor, placed++);
            else if (parent === null)
                bin.insert_child_at_index(actor, placed++);
        }

        // Anything past what we placed is a child we no longer track.
        for (let i = bin.get_n_children() - 1; i >= placed; i--)
            bin.remove_child(bin.get_child_at_index(i));
    }

    _paginate() {
        let index = 0;
        for (let row = this._notificationbin.get_first_child(); row !== null; row = row.get_next_sibling()) {
            let visible = index++ < this._visibleRows;
            if (row.visible !== visible)
                row.visible = visible;
        }
    }

    _queueNextPage() {
        if (this._nextPageId > 0 || !this._isNearListEnd())
            return;
        // Not from the handler itself: it can run while the list is being allocated.
        this._nextPageId = Mainloop.idle_add(() => {
            this._nextPageId = 0;
            if (this._isNearListEnd()) {
                this._visibleRows += ROWS_PER_PAGE;
                this._paginate();
            }
            return false;
        });
    }

    _isNearListEnd() {
        let {value, upper, page_size} = this.scrollview.get_vscroll_bar().adjustment;
        return this.menu.isOpen && page_size > 0 &&
            this._notificationbin.get_n_children() > this._visibleRows &&
            value + 2 * page_size >= upper;
    }

    _show_hide_tray() { // Show or hide the notification tray.
        if(!global.settings.get_boolean(PANEL_EDIT_MODE_KEY)) {
            if (this.notifications.length || this.showEmptyTray) {
                this.actor.show();
            } else {
                this.actor.hide();
            }
        }
    }

    _on_panel_edit_mode_changed () {
        if (global.settings.get_boolean(PANEL_EDIT_MODE_KEY)) {
            this.actor.show();
        } else {
            this.update_list();
        }
    }

    on_applet_added_to_panel() {
        this.on_orientation_changed(this._orientation);
        MessageTray.extensionsHandlingNotifications++;
    }

    on_orientation_changed (orientation) {
        this._orientation = orientation;

        this._arrangeDisplay();
    }

    on_applet_clicked(event) {
        this._openMenu();
    }

    on_btn_open_system_settings_clicked() {
        Util.spawnCommandLine("cinnamon-settings notifications");
    }

    _update_timestamp() {
        let len = this.notifications.length;
        if (len === 0)
            return;

        // Read the clock format and the time once, not once per notification.
        let use_24h = this._interfaceSettings.get_boolean('clock-use-24h');
        let now = new Date();

        for (let i = 0; i < len; i++) {
            let notification = this.notifications[i];
            // set_text skips unchanged strings, which is most of them once the
            // relative suffix stops changing after an hour.
            notification._timeLabel.set_text(timeify(notification._timestamp, use_24h, now));
        }
    }

    _stop_blinking () {
        this._blinking = false;
        if (this._blinkTimeoutId > 0) {
            Mainloop.source_remove(this._blinkTimeoutId);
            this._blinkTimeoutId = 0;
        }
    }

    critical_blink () {
        this._blinkTimeoutId = 0;
        if (!this._blinking)
            return;
        if (this._blink_toggle) {
            this._applet_icon_box.child = this._crit_icon;
        } else {
            this._applet_icon_box.child = this._alt_crit_icon;
        }
        this._blink_toggle = !this._blink_toggle;
        this._blinkTimeoutId = Mainloop.timeout_add_seconds(1, Lang.bind(this, this.critical_blink));
    }
}

function main(metadata, orientation, panel_height, instanceId) {
    return new CinnamonNotificationsApplet(metadata, orientation, panel_height, instanceId);
}

function stringify(count) {
    if (count === 0) {
        return _("No notifications");
    } else {
        return ngettext("%d notification", "%d notifications", count).format(count);
    }
}

function timeify(orig_time, use_24h, now) {
    let diff = Math.floor((now.getTime() - orig_time.getTime()) / 1000); // get diff in seconds
    let str;
    if (use_24h) {
        str = orig_time.toLocaleFormat('%x, %T');
    } else {
        str = orig_time.toLocaleFormat('%x, %r');
    }
    switch (true) {
        case (diff <= 15): {
            str += " (" + _("just now") + ")";
            break;
        } case (diff > 15 && diff <= 59): {
            str += " (" + ngettext("%d second ago", "%d seconds ago", diff).format(diff) + ")";
            break;
        } case (diff > 59 && diff <= 3540): {
            let diff_minutes = Math.floor(diff / 60);
            str += " (" + ngettext("%d minute ago", "%d minutes ago", diff_minutes).format(diff_minutes) + ")";
            break;
        }
    }
    return str;
}

const Applet = imports.ui.applet;
const Clutter = imports.gi.Clutter;
const Main = imports.ui.main;
const Gtk = imports.gi.Gtk;
const Gio = imports.gi.Gio;
const PopupMenu = imports.ui.popupMenu;
const St = imports.gi.St;
const Mainloop = imports.mainloop;
const Placeholder = imports.ui.placeholder;
const Urgency = imports.ui.messageTray.Urgency;
const MessageTray = imports.ui.messageTray;
const NotificationDestroyedReason = imports.ui.messageTray.NotificationDestroyedReason;
const Settings = imports.ui.settings;
const Gettext = imports.gettext.domain("cinnamon-applets");
const Util = imports.misc.util;
const SignalManager = imports.misc.signalManager;

const PANEL_EDIT_MODE_KEY = "panel-edit-mode";

class CinnamonNotificationsApplet extends Applet.TextIconApplet {
    constructor(metadata, orientation, panel_height, instanceId) {
        super(orientation, panel_height, instanceId);

        this.setAllowedLayout(Applet.AllowedLayout.BOTH);

        // Settings
        this.settings = new Settings.AppletSettings(this, metadata.uuid, instanceId);
        this._interfaceSettings = new Gio.Settings({schema_id: 'org.cinnamon.desktop.interface'});
        this.settings.bind("ignoreTransientNotifications", "ignoreTransientNotifications");
        this.settings.bind("showEmptyTray", "showEmptyTray", this._showHideTray);
        this.settings.bind("keyOpen", "keyOpen", this._setKeybinding);
        this.settings.bind("keyClear", "keyClear", this._setKeybinding);
        this.settings.bind("showNotificationCount", "showNotificationCount", this._updateList);
        this.settings.bind("showNewestFirst", "showNewestFirst", this._updateList);
        this._setKeybinding();

        // Layout
        this._orientation = orientation;
        this.menuManager = new PopupMenu.PopupMenuManager(this);
        this.menu = new Applet.AppletPopupMenu(this, orientation);
        this.menu.setCustomStyleClass('notification-applet');
        this.menuManager.addMenu(this.menu);

        this._applet_context_menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        this._applet_context_menu.addSettingsAction(_("Notification Settings"), 'notifications');

        // Lists
        this.notifications = [];    // The list of notifications, in order from oldest to newest.

        // Events
        this.signals = new SignalManager.SignalManager(null);
        this.signals.connect(Main.messageTray, 'notify-applet-update', this._notificationAdded.bind(this));
        this.signals.connect(global.settings, 'changed::' + PANEL_EDIT_MODE_KEY, this._on_panel_edit_mode_changed.bind(this));

        // States
        this._blinking = false;
        this._blinkToggle = false;
        this._blinkTimeoutId = 0;

        this._display();
    }

    _setKeybinding() {
        Main.keybindingManager.addXletHotKey(this, "notification-open", this.keyOpen, this._openMenu.bind(this));
        Main.keybindingManager.addXletHotKey(this, "notification-clear", this.keyClear, this._clearAll.bind(this));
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

    on_applet_removed_from_panel() {
        this._stopBlinking();
        Main.keybindingManager.removeXletHotKey(this, "notification-open");
        Main.keybindingManager.removeXletHotKey(this, "notification-clear");

        MessageTray.extensionsHandlingNotifications--;
        if (MessageTray.extensionsHandlingNotifications === 0) {
            this._clearAll();
        }

        // Whatever is still listed keeps its handlers otherwise, and the applet with them.
        for (let n of this.notifications)
            this._disconnectNotificationSignals(n);

        this.signals.disconnectAllSignals();
        this.settings.finalize();
        this._criticalIcon.destroy();
        this._altCriticalIcon.destroy();

        // Otherwise every reload leaks another menu, still drawable above a dead applet.
        this.menuManager.removeMenu(this.menu);
        this.menu.destroy();
    }

    _openMenu() {
        this._updateTimestamp();
        this.menu.toggle();
    }

    _display() {
        // Always start the applet empty, void of any notifications.
        this.set_applet_icon_symbolic_name("empty-notif");
        this.set_applet_tooltip(_("Notifications"));

        // Setup the notification container.
        this._maincontainer = new St.BoxLayout({
            name: 'traycontainer',
            vertical: true
        });

        this._notificationbin = new St.BoxLayout({ vertical:true });

        this.placeHolder = new Placeholder.Placeholder({
            icon_name:'xsi-notifications-disabled-symbolic',
            title: _("No Notifications"),
        });
        this.menu.box.add_child(this.placeHolder);

        this.clearBox = new St.BoxLayout({
            style_class: 'clear-notification-box',
            x_align: Clutter.ActorAlign.END,
        });
        const button = new St.Button({
            style_class: 'button',
            label: _("Clear"),
            can_focus: true,
        });
        button.connect('clicked', this._clearAll.bind(this));
        this.clearBox.add_child(button);
        this.clearBox.hide();

        this.menu.addActor(this._maincontainer);
        this.menu.addActor(this.clearBox);

        this.scrollview = new St.ScrollView({
            x_fill: true,
            y_fill: true,
            y_align: St.Align.START,
            style_class: "vfade",
        });
        this._maincontainer.add(this.scrollview);
        this.scrollview.add_actor(this._notificationbin);
        this.scrollview.set_policy(St.PolicyType.NEVER, St.PolicyType.AUTOMATIC);
        this.scrollview.set_clip_to_allocation(true);

        let vscroll = this.scrollview.get_vscroll_bar();
        vscroll.connect('scroll-start', () => {
            this.menu.passEvents = true;
        });
        vscroll.connect('scroll-stop', () => {
            this.menu.passEvents = false;
        });

        // Alternative tray icons.
        this._criticalIcon = new St.Icon({
            icon_name: 'critical-notif',
            icon_type: St.IconType.SYMBOLIC,
            reactive: true,
            track_hover: true,
            style_class: 'system-status-icon',
        });
        this._altCriticalIcon = new St.Icon({
            icon_name: 'alt-critical-notif',
            icon_type: St.IconType.SYMBOLIC,
            reactive: true,
            track_hover: true,
            style_class: 'system-status-icon',
        });

        this._on_panel_edit_mode_changed();
    }

    _arrangeDisplay() {
        // Remove menu actors so we can put them back in a different order according to orientation.
        this.menu.box.remove_all_children();

        if (this._orientation == St.Side.BOTTOM) {
            this.menu.box.add_child(this.placeHolder);
            this.menu.addActor(this._maincontainer);
            this.menu.addActor(this.clearBox);
        } else {
            this.menu.addActor(this.clearBox);
            this.menu.box.add_child(this.placeHolder);
            this.menu.addActor(this._maincontainer);
        }
    }

    _notificationAdded(mtray, notification) { // Notification event handler.
        // Ignore transient notifications?
        if (this.ignoreTransientNotifications && notification.isTransient) {
            notification.destroy();
            return;
        }

        // The tray hands a notification back after hiding its banner even if it was
        // destroyed meanwhile, and the actor is gone by then.
        if (notification._destroyed) {
            let _destroyedIndex = this.notifications.indexOf(notification);
            if (_destroyedIndex != -1) {
                this.notifications.splice(_destroyedIndex, 1);
                this._updateList();
            }
            return;
        }

        notification.actor.unparent();
        let existing_index = this.notifications.indexOf(notification);
        if (existing_index != -1) { // This notification is already listed.
            notification._inNotificationBin = true;
            global.reparentActor(notification.actor, this._notificationbin);
            notification._timeLabel.show();
            this._updateList();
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
            this._updateList();
        });
        notification._timeLabel.show();

        this._updateList();
    }

    _updateList() {
        try {
            let count = this.notifications.length;
            if (count > 0) {    // There are notifications.
                this.actor.show();
                this.placeHolder.hide();
                this.clearBox.show();
                this.set_applet_label(count.toString());
                this._reorderNotifications();
                // Find max urgency and derive list icon.
                let _maxUrgency = -1;
                for (let i = 0; i < count; i++) {
                    let _curUrgency = this.notifications[i].urgency;
                    if (_curUrgency > _maxUrgency)
                        _maxUrgency = _curUrgency;
                }
                switch (_maxUrgency) {
                    case Urgency.LOW:
                        this._stopBlinking();
                        this.set_applet_icon_symbolic_name("low-notif");
                        break;
                    case Urgency.NORMAL:
                    case Urgency.HIGH:
                        this._stopBlinking();
                        this.set_applet_icon_symbolic_name("normal-notif");
                        break;
                    case Urgency.CRITICAL:
                        if (!this._blinking && this._blinkTimeoutId === 0) {
                            this._blinking = true;
                            this.criticalBlink();
                        }
                        break;
                }
            } else {    // There are no notifications.
                this._stopBlinking();
                this.set_applet_label('');
                this.set_applet_icon_symbolic_name("empty-notif");
                this.placeHolder.show();
                this.clearBox.hide();
                if (!this.showEmptyTray) {
                    this.actor.hide();
                }
            }

            if (!this.showNotificationCount) {  // Don't show notification count
                this.set_applet_label('');
            }
            this._notificationbin.queue_relayout();
        }
        catch (e) {
            global.logError(e);
        }
    }

    _clearAll() {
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
        this._updateList();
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

    _showHideTray() { // Show or hide the notification tray.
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
            this._updateList();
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

    _updateTimestamp() {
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

    _stopBlinking () {
        this._blinking = false;
        if (this._blinkTimeoutId > 0) {
            Mainloop.source_remove(this._blinkTimeoutId);
            this._blinkTimeoutId = 0;
        }
    }

    criticalBlink () {
        this._blinkTimeoutId = 0;
        if (!this._blinking)
            return;
        if (this._blinkToggle) {
            this._applet_icon_box.child = this._criticalIcon;
        } else {
            this._applet_icon_box.child = this._altCriticalIcon;
        }
        this._blinkToggle = !this._blinkToggle;
        this._blinkTimeoutId = Mainloop.timeout_add_seconds(1, this.criticalBlink.bind(this));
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

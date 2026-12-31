const Applet = imports.ui.applet;
const Clutter = imports.gi.Clutter;
const GObject = imports.gi.GObject;
const Gio = imports.gi.Gio;
const GLib = imports.gi.GLib;
const Interfaces = imports.misc.interfaces
const LoginManager = imports.misc.loginManager;
const Pango = imports.gi.Pango;
const PowerUtils = imports.misc.powerUtils;
const St = imports.gi.St;
const Tooltips = imports.ui.tooltips;
const PopupMenu = imports.ui.popupMenu;
const Main = imports.ui.main;
const Settings = imports.ui.settings;

const BrightnessBusName = "org.cinnamon.SettingsDaemon.Power.Screen";
const KeyboardBusName = "org.cinnamon.SettingsDaemon.Power.Keyboard";

const CSD_BACKLIGHT_NOT_SUPPORTED_CODE = 1;
const CSD_SCHEMA = "org.cinnamon.settings-daemon.plugins.power";

const PANEL_EDIT_MODE_KEY = "panel-edit-mode";

const {
    UPDeviceKind,
    UPDeviceLevel,
    UPDeviceState
} = PowerUtils;

const POWER_PROFILES = {
    "power-saver": _("Power Saver"),
    "balanced": _("Balanced"),
    "performance": _("Performance")
};

// UPower guesses the kind of peripherals from their input nodes, and a mouse
// on a shared receiver often comes out as a keyboard, so prefer names for them.
function getDeviceDescription(device, aliases, systemByKind = false) {
    let [device_id, vendor, model, device_kind] = device;
    let isSystem = device_kind == UPDeviceKind.BATTERY || device_kind == UPDeviceKind.UPS;

    let description = PowerUtils.deviceKindToString(device_kind);
    if ((vendor != "" || model != "") && !(systemByKind && isSystem)) {
        description = [vendor, model].filter(s => s != "").join(" ");
    }

    for (let i = 0; i < aliases.length; ++i) {
        let alias = aliases[i];
        try {
            let parts = alias.split(':=');
            if (parts[0] == device_id) {
                description = parts[1];
            }
        }
        catch (e) {
            // ignore malformed aliases
            global.logError(alias);
        }
    }

    return description;
}

class DeviceItem extends PopupMenu.PopupBaseMenuItem {
    constructor(device, status, aliases) {
        super({ reactive: false });

        let [device_id, vendor, model, device_kind, icon, percentage, state, battery_level, time] = device;

        this._box = new St.BoxLayout({
            style_class: 'power-device',
        });
        this._vbox = new St.BoxLayout({
            style_class: 'power-device',
            vertical: true,
        });

        let description = getDeviceDescription(device, aliases);

        let statusLabel = null;

        if (battery_level == UPDeviceLevel.NONE) {
            this.label = new St.Label({
                text: "%d%% %s".format(Math.round(percentage), description),
                style_class: 'device-name',
            });
            statusLabel = new St.Label({
                text: "%s".format(status),
                style_class: 'device-status',
            });
        } else {
            this.label = new St.Label({
                text: "%s".format(description),
                style_class: 'device-name',
            });
            statusLabel = new St.Label({
                text: "%s".format(PowerUtils.deviceLevelToString(battery_level)),
                style_class: 'device-status',
            });
        }

        let device_icon = PowerUtils.deviceKindToIcon(device_kind, icon);
        if (device_icon == icon) {
            this._icon = new St.Icon({
                gicon: Gio.icon_new_for_string(icon),
                icon_type: St.IconType.SYMBOLIC,
                icon_size: 24,
                style_class: 'device-icon',
            });
        }
        else {
            this._icon = new St.Icon({
                icon_name: device_icon,
                icon_type: St.IconType.SYMBOLIC,
                icon_size: 24,
                style_class: 'device-icon',
            });
        }

        this._box.add_child(this._icon);
        this._vbox.add_child(this.label);
        this._vbox.add_child(statusLabel);
        this._box.add_child(this._vbox);

        this.addActor(this._box);
    }
}

class BrightnessSlider extends PopupMenu.PopupSliderMenuItem {
    constructor(applet, label, icon, busName, minimum_value, readyCallback) {
        super(0);
        this.actor.hide();

        this._applet = applet;
        this._seeking = false;
        this._minimum_value = minimum_value;
        this._step = .05;
        this._readyCallback = readyCallback || null;
        this.proxy = null;
        this._setupTimeoutId = 0;

        this.connect("drag-begin", () => {
            this._seeking = true;
        });
        this.connect("drag-end", () => {
            this._seeking = false;
        });

        const hbox = new St.BoxLayout({ style_class: 'power-device' });
        this.icon = new St.Icon({
            style_class: 'device-icon',
            icon_name: icon,
            icon_type: St.IconType.SYMBOLIC,
            icon_size: 24,
        });
        hbox.add_child(this.icon);

        this.removeActor(this._slider);
        hbox.add_child(this._slider);
        this._slider.set_x_expand(true);
        this.addActor(hbox,  { span: -1, expand: true });

        this.label = label;
        this.tooltipText = label;
        this.tooltip = new Tooltips.Tooltip(this.actor, this.tooltipText);

        this.actor.connect("destroy", () => {
            if (this._setupTimeoutId > 0) {
                GLib.source_remove(this._setupTimeoutId);
                this._setupTimeoutId = 0;
            }
        });

        this._setupTimeoutId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 3, () => {
            this._setupTimeoutId = 0;
            Interfaces.getDBusProxyAsync(busName, this._dbusAcquired.bind(this));
            return GLib.SOURCE_REMOVE;
        });
    }

    _dbusAcquired(proxy, error) {
        if (error)
            return;

        this.proxy = proxy;

        this.connect("value-changed", this._sliderChanged.bind(this));
        this.proxy.connectSignal('Changed', this._getBrightness.bind(this));
        this._applet.menu.connect("open-state-changed", this._getBrightnessForcedUpdate.bind(this));

        if (this._readyCallback) {
            this._readyCallback();
        }

        // The proxy can resolve before csd-power has claimed its bus name during
        // session startup, in which case these calls fail with ServiceUnknown and
        // the slider would stay hidden forever. Re-query whenever the service
        // appears so we recover once csd-power is up.
        this.proxy.connect("notify::g-name-owner", this._serviceAppeared.bind(this));
        this._serviceAppeared();
    }

    _serviceAppeared() {
        if (this.proxy.g_name_owner == null)
            return;

        this.proxy.GetPercentageRemote((b, error) => {
            if (error)
                return;

            this._updateBrightnessLabel(b);
            this.setValue(b / 100);
            this.actor.show();
        });

        try {
            this.proxy.GetStepRemote((step, error) => {
                if (error != null) {
                    if (error.code != CSD_BACKLIGHT_NOT_SUPPORTED_CODE) {
                        global.logError(`Could not get backlight step: ${error.message}`);
                    }
                    return;
                }
                this._step = (step / 100);
            });
        } catch (e) {
            // step stays at default
        }
    }

    _sliderChanged(slider, value) {
        if (value < this._minimum_value) {
            value = this._minimum_value;
        }

        let i = this._minimum_value;
        let v = value;
        let step = this._step;

        while (i < 1.0) {
            if (v > (i + step)) {
                i = i + step;
                continue;
            }

            if (((i + step) - v) < (v - i)) {
                v = i + step;
            } else {
                v = i;
            }

            break;
        }

        this.setValue(v);

        // A non-zero minimum brightness can cause our stepped value
        // to exceed 100, making the slider jitter (because c-s-d rejects
        // the value)
        this._setBrightness(Math.min(100, Math.round(v * 100)));
    }

    _getBrightness() {
        //This func is called when dbus signal is received.
        //Only update items value when slider is not used
        if (!this._seeking)
            this._getBrightnessForcedUpdate();
    }

    _getBrightnessForcedUpdate() {
        this.proxy.GetPercentageRemote((b) => {
            this._updateBrightnessLabel(b);
            this.setValue(b / 100);
        });
    }

    _setBrightness(value) {
        this.proxy.SetPercentageRemote(value, (b) => {
            this._updateBrightnessLabel(b);
        });
    }

    _updateBrightnessLabel(value) {
        this.tooltipText = this.label;
        if (value)
            this.tooltipText += ": " + value + "%";

        this.tooltip.set_text(this.tooltipText);
        if (this._dragging)
            this.tooltip.show();
    }

    /* Overriding PopupSliderMenuItem so we can modify the scroll step */
    _onScrollEvent(actor, event) {
        let direction = event.get_scroll_direction();

        if (direction == Clutter.ScrollDirection.DOWN) {
            this.proxy.StepDownRemote(function () { });
        }
        else if (direction == Clutter.ScrollDirection.UP) {
            this.proxy.StepUpRemote(function () { });
        }

        this._slider.queue_repaint();
    }
}

var ProfilesLayout = GObject.registerClass(
class ProfilesLayout extends St.BoxLayout {
    _init() {
        super._init({
            style_class: 'profiles-layout',
            vertical: true,
        });

        this._buttonBox = new St.BoxLayout({
            layout_manager: new Clutter.BoxLayout({
                homogeneous: true,
                spacing: 6,
            }),
        });
        this.add_child(this._buttonBox);
    }

    addButton(profileName, checked) {
        let iconName = 'balanced';
        let text;
        if (profileName === 'Balanced') {
            iconName = 'xsi-power-profile-balanced-symbolic';
            text = _("Balanced");
        }
        if (profileName === 'Performance') {
            iconName = 'xsi-power-profile-performance-symbolic';
            text = _("Performance");
        }
        if (profileName === 'Power Saver') {
            iconName = 'xsi-power-profile-power-saver-symbolic';
            text = _("Power Saver");
        }

        const layout = new St.BoxLayout({
            vertical: true,
        });

        const icon = new St.Icon ({
            icon_name: iconName,
            icon_type: St.IconType.SYMBOLIC,
        });

        const button = new St.Button({
            style_class: 'icon-button',
            toggle_mode: true,
            checked: checked,
        });
        button.set_x_align(Clutter.ActorAlign.CENTER);
        button.child = icon;

        const label = new St.Label({
            style_class: 'profile-label',
            text: text,
        });
        label.set_x_align(Clutter.ActorAlign.CENTER);
        label.clutter_text.set_ellipsize(Pango.EllipsizeMode.NONE);

        layout.add_child(button);
        layout.add_child(label);
        this._buttonBox.add_child(layout);

        return button;
    }
});

class CinnamonPowerApplet extends Applet.TextIconApplet {
    constructor(metadata, orientation, panel_height, instanceId) {
        super(orientation, panel_height, instanceId);

        this.setAllowedLayout(Applet.AllowedLayout.BOTH);

        this.metadata = metadata;

        // Cancels in-flight UPower calls when the applet goes away, so their
        // callbacks don't run against a destroyed applet.
        this._cancellable = new Gio.Cancellable();

        this.settings = new Settings.AppletSettings(this, metadata.uuid, instanceId);

        Main.systrayManager.registerTrayIconReplacement("power", metadata.uuid);
        Main.systrayManager.registerTrayIconReplacement("battery", metadata.uuid);

        this.menuManager = new PopupMenu.PopupMenuManager(this);
        this.menu = new Applet.AppletPopupMenu(this, orientation);
        this.menu.setCustomStyleClass('power-applet');
        this.menuManager.addMenu(this.menu);

        this._applet_context_menu.addSettingsAction(_("Power Settings"), 'power');

        this.aliases = global.settings.get_strv("device-aliases");

        this._deviceItems = [];
        this._devices = [];
        this._primaryDeviceId = null;
        this.panel_icon_name = ''; // remember the panel icon name (so we only set it when it actually changes)

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        this.brightness = new BrightnessSlider(this, _("Brightness"), "display-brightness-symbolic", BrightnessBusName, 0, () => {
            this._updateAmbientVisibility();
            this._brightnessPropsId = this.brightness.proxy.connect("g-properties-changed",
                () => this._updateAmbientVisibility());
        });
        this.menu.addMenuItem(this.brightness);

        this._ambientItem = new PopupMenu.PopupSwitchMenuItem(_("Adjust automatically"), false);
        this._ambientItem.actor.hide();
        this.menu.addMenuItem(this._ambientItem);
        this._csdSettings = new Gio.Settings({ schema_id: CSD_SCHEMA });
        this._ambientItem.setToggleState(this._csdSettings.get_boolean("ambient-enabled"));
        this._ambientItem.connect("toggled", (item) => {
            this._csdSettings.set_boolean("ambient-enabled", item.state);
        });
        this._ambientSettingId = this._csdSettings.connect("changed::ambient-enabled", () => {
            this._ambientItem.setToggleState(this._csdSettings.get_boolean("ambient-enabled"));
        });

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        this.keyboard = new BrightnessSlider(this, _("Keyboard backlight"), "keyboard-brightness-symbolic", KeyboardBusName, 0);
        this.menu.addMenuItem(this.keyboard);

        this._profilesProxy = null;
        this._profilesSeparator = new PopupMenu.PopupSeparatorMenuItem();
        this._profilesSeparator.actor.hide();
        this.menu.addMenuItem(this._profilesSeparator);
        this.contentSection = new PopupMenu.PopupMenuSection();
        this.menu.addMenuItem(this.contentSection);
        this._connectPowerProfiles();

        this.actor.connect("scroll-event", this._onScrollEvent.bind(this));

        this._proxy = null;

        this._panelEditModeId = global.settings.connect('changed::' + PANEL_EDIT_MODE_KEY,
            () => this._onPanelEditModeChanged());

        this.csd_power_watch_id = Gio.bus_watch_name(Gio.BusType.SESSION, "org.cinnamon.SettingsDaemon.Power", 0, (c, name) => {
            Interfaces.getDBusProxyAsync("org.cinnamon.SettingsDaemon.Power", (proxy, error) => {
                Gio.bus_unwatch_name(this.csd_power_watch_id);
                this.csd_power_watch_id = 0;

                if (error) {
                    global.logError("Could not connect to csd-power", error.message);
                    return;
                }

                this._proxy = proxy;

                this._proxyPropsId = this._proxy.connect("g-properties-changed",
                    () => this._devicesChanged());
                this._proxyDevicesId = this._proxy.connectSignal("DevicesChanged",
                    () => this._devicesChanged());
                this._deviceAliasesId = global.settings.connect('changed::device-aliases',
                    () => this._on_device_aliases_changed());
                this.settings.bind("labelinfo", "labelinfo", this._devicesChanged);
                this.settings.bind("showmulti", "showmulti", this._devicesChanged);

                this._devicesChanged();
            });
        }, null);

        this._loginManager = LoginManager.getLoginManager();
        this._sleepId = this._loginManager.connect('prepare-for-sleep', (aboutToSuspend) => {
            if (!aboutToSuspend)
                this._devicesChanged();
        });

        this.set_show_label_in_vertical_panels(false);
    }

    _updateAmbientVisibility() {
        if (this.brightness.proxy && this.brightness.proxy.AmbientLightSupported) {
            this._ambientItem.actor.show();
        } else {
            this._ambientItem.actor.hide();
        }
    }

    _onPanelEditModeChanged() {
        if (global.settings.get_boolean(PANEL_EDIT_MODE_KEY)) {
            if (!this.actor.visible) {
                this.set_applet_icon_symbolic_name("xsi-battery-missing");
                this.set_applet_enabled(true);
            }
        }
        else {
            this._devicesChanged();
        }
    }

    _on_device_aliases_changed() {
        this.aliases = global.settings.get_strv("device-aliases");
        this._devicesChanged();
    }

    _onButtonPressEvent(actor, event) {
        //toggle keyboard brightness on middle click
        if (event.get_button() === 2) {
            this.keyboard.proxy.ToggleRemote(function () { });
        }
        return Applet.Applet.prototype._onButtonPressEvent.call(this, actor, event);
    }

    on_applet_clicked(event) {
        this.menu.toggle();
    }

    _onScrollEvent(actor, event) {
        //adjust screen brightness on scroll
        let direction = event.get_scroll_direction();
        if (direction == Clutter.ScrollDirection.UP) {
            this.brightness.proxy.StepUpRemote(function () { });
        } else if (direction == Clutter.ScrollDirection.DOWN) {
            this.brightness.proxy.StepDownRemote(function () { });
        }
        this.brightness._getBrightnessForcedUpdate();
    }

    _getDeviceStatus(device) {
        let status = "";
        let [device_id, vendor, model, device_kind, icon, percentage, state, battery_level, seconds] = device;

        let time = Math.round(seconds / 60);
        let minutes = time % 60;
        let hours = Math.floor(time / 60);

        if (state == UPDeviceState.UNKNOWN) {
            status = "";
        }
        else if (state == UPDeviceState.CHARGING) {
            if (time == 0) {
                status = _("Charging");
            }
            else if (time >= 60) {
                if (minutes == 0) {
                    status = ngettext("Charging - %d hour until fully charged", "Charging - %d hours until fully charged", hours).format(hours);
                }
                else {
                    /* Translators: this is a time string, as in "%d hours %d minutes remaining" */
                    let template = _("Charging - %d %s %d %s until fully charged");
                    status = template.format(hours, ngettext("hour", "hours", hours), minutes, ngettext("minute", "minutes", minutes));
                }
            }
            else {
                status = ngettext("Charging - %d minute until fully charged", "Charging - %d minutes until fully charged", minutes).format(minutes);
            }
        }
        else if (state == UPDeviceState.FULLY_CHARGED) {
            status = _("Fully charged");
        }
        else if (state == UPDeviceState.DISCHARGING) {
            if (time == 0) {
                status = _("Using battery power");
            }
            else if (time >= 60) {
                if (minutes == 0) {
                    status = ngettext("Using battery power - %d hour remaining", "Using battery power - %d hours remaining", hours).format(hours);
                }
                else {
                    /* Translators: this is a time string, as in "%d hours %d minutes remaining" */
                    let template = _("Using battery power - %d %s %d %s remaining");
                    status = template.format(hours, ngettext("hour", "hours", hours), minutes, ngettext("minute", "minutes", minutes));
                }
            }
            else {
                status = ngettext("Using battery power - %d minute remaining", "Using battery power - %d minutes remaining", minutes).format(minutes);
            }
        }
        else if (state == UPDeviceState.EMPTY) {
            status = _("Fully discharged");
        }
        else {
            status = _("Not charging");
        }

        return status;
    }

    on_panel_height_changed() {
        if (this._proxy)
            this._devicesChanged();
    }

    showDeviceInPanel(device) {
        let [device_id, vendor, model, device_kind, icon, percentage, state, battery_level, seconds] = device;
        let status = this._getDeviceStatus(device);
        this.set_applet_tooltip(status);
        let labelText = "";
        if (this.labelinfo == "nothing") {
            ;
        }
        else if (this.labelinfo == "time" && seconds != 0) {
            let time = Math.round(seconds / 60);
            let minutes = time % 60;
            let hours = Math.floor(time / 60);
            labelText = C_("time of battery remaining", "%d:%02d").format(hours, minutes);
        }
        else if (this.labelinfo == "percentage" || (this.labelinfo == "percentage_time" && seconds == 0)) {
            labelText = C_("percent of battery remaining", "%d%%").format(Math.round(percentage));
        }
        else if (this.labelinfo == "percentage_time") {
            let time = Math.round(seconds / 60);
            let minutes = Math.floor(time % 60);
            let hours = Math.floor(time / 60);
            labelText = C_("percent of battery remaining", "%d%%").format(Math.round(percentage)) + " (" +
                C_("time of battery remaining", "%d:%02d").format(hours, minutes) + ")";
        }
        this.set_applet_label(labelText);

        if (icon) {
            if (this.panel_icon_name != icon) {
                this.panel_icon_name = icon;
                this.set_applet_icon_symbolic_name('xsi-battery-level-100');
                let gicon = Gio.icon_new_for_string(icon);
                this._applet_icon.gicon = gicon;
            }
        }
        else {
            if (this.panel_icon_name != 'xsi-battery-level-100') {
                this.panel_icon_name = 'xsi-battery-level-100';
                this.set_applet_icon_symbolic_name('xsi-battery-level-100');
            }
        }

        this._applet_icon.set_style_class_name('system-status-icon');
    }

    _connectPowerProfiles() {
        const candidates = [
            ["net.hadess.PowerProfiles", "/net/hadess/PowerProfiles"],
            ["org.freedesktop.UPower.PowerProfiles", "/org/freedesktop/UPower/PowerProfiles"]
        ];

        const tryNext = () => {
            const candidate = candidates.shift();
            if (!candidate)
                return;

            const [name, path] = candidate;
            const PowerProfilesProxy = Gio.DBusProxy.makeProxyWrapper(`<node>
              <interface name="${name}">
                <property name="ActiveProfile" type="s" access="readwrite" />
                <property name="PerformanceDegraded" type="s" access="read" />
                <property name="Profiles" type="aa{sv}" access="read" />
                <property name="ActiveProfileHolds" type="aa{sv}" access="read" />
              </interface>
            </node>`);

            new PowerProfilesProxy(Gio.DBus.system, name, path, (proxy, error) => {
                if (this._cancellable.is_cancelled())
                    return;

                if (error || !proxy.Profiles) {
                    tryNext();
                    return;
                }

                this._profilesProxy = proxy;
                this.ActiveProfile = proxy.ActiveProfile;
                this.Profiles = proxy.Profiles;

                this._proxyId = proxy.connect("g-properties-changed", (proxy, changed, invalidated) => {
                    for (let [changedProperty, changedValue] of Object.entries(changed.deepUnpack())) {
                        if (["ActiveProfile", "Profiles"].includes(changedProperty))
                            this[changedProperty] = changedValue.deepUnpack();
                        this._updateProfile();
                    }
                });

                this._profilesSeparator.actor.show();
                this._updateProfile();
            }, this._cancellable);
        };

        tryNext();
    }

    _updateProfile() {
        this.profileLayout?.destroy();

        this.profileLayout = new ProfilesLayout();
        this.contentSection.actor.add_child(this.profileLayout);

        for (let profileNum = 0; profileNum < this.Profiles.length; profileNum++) {
            let profileName = this.Profiles[profileNum].Profile.unpack();
            let item;
            if (profileName == this.ActiveProfile) {
                this.profileIndex = profileNum;
                item = this.profileLayout.addButton(POWER_PROFILES[profileName], true);
            } else {
                item = this.profileLayout.addButton(POWER_PROFILES[profileName], false);
                item.connect('clicked', () => {
                    this._changeProfile(profileName);
                    this.menu.toggle();
                });
            }
        }
    }

    _changeProfile(newProfile) {
        this._profilesProxy.ActiveProfile = newProfile;
        this.ActiveProfile = this._profilesProxy.ActiveProfile;
    }

    _devicesChanged() {

        this._devices = [];
        this._primaryDevice = null;
        this._primaryDeviceId = null;

        if (!this._proxy)
            return;

        // Identify the primary battery device
        this._proxy.GetPrimaryDeviceRemote(this._cancellable, (device, error) => {
            if (error?.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                return;

            if (error) {
                this._primaryDeviceId = null;
            }
            else {
                if (device.length == 1) {
                    // Primary Device can be an array of primary devices rather than a single device, in that case, take the first one.
                    device = device[0];
                }
                let [device_id, vendor, model, device_kind, icon, percentage, state, battery_level, seconds] = device
                this._primaryDeviceId = device_id;
            }

            // Scan battery devices
            this._proxy.GetDevicesRemote(this._cancellable, (result, error) => {
                if (error?.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                    return;

                this._deviceItems.forEach(function (i) { i.destroy(); });
                this._deviceItems = [];
                let devices_stats = [];
                let pct_support_count = 0;
                let _devices = []; let _deviceItems = [];

                if (!error) {
                    let devices = result[0];
                    let position = 0;
                    for (let i = 0; i < devices.length; i++) {
                        let [device_id, vendor, model, device_kind, icon, percentage, state, battery_level, seconds] = devices[i];

                        // Ignore LINE_POWER devices
                        if (device_kind == UPDeviceKind.LINE_POWER)
                            continue;

                        // Ignore devices which state is unknown
                        if (state == UPDeviceState.UNKNOWN)
                            continue;

                        let description = getDeviceDescription(devices[i], this.aliases, true);

                        if (PowerUtils.reportsPreciseLevels(battery_level)) {
                            // Devices that give accurate % charge will return this for battery level.
                            pct_support_count++;
                            devices_stats.push("%s (%d%%)".format(description, percentage));
                        } else {
                            devices_stats.push("%s (%s)".format(description, PowerUtils.deviceLevelToString(battery_level)));
                        }
                        _devices.push(devices[i]);

                        if (this._primaryDeviceId == null || this._primaryDeviceId == device_id) {
                            // Info for the primary battery (either the primary device, or any battery device if there is no primary device)
                            if (device_kind == UPDeviceKind.BATTERY && this._primaryDevice == null) {
                                this._primaryDevice = devices[i];
                            }
                        }

                        let status = this._getDeviceStatus(devices[i]);
                        let item = new DeviceItem(devices[i], status, this.aliases);
                        this.menu.addMenuItem(item, position);
                        _deviceItems.push(item);
                        position++;
                    }
                }
                else {
                    global.logError(error);
                }


                this._devices = _devices;
                this._deviceItems = _deviceItems;

                // The menu is built. Below, we update the information present in the panel (icon, tooltip and label)
                this.set_applet_enabled(true);
                let panel_device = null;

                // Things should only ever be in the panel if they provide accurate reporting (percentages), otherwise
                // they're probably not likely to drain quickly enough to merit showing except on demand, in the popup menu.

                // One or more devices, one is a real battery, and multi-device is disabled
                if (this._primaryDevice != null && (!this.showmulti || (this._devices.length === 1) && pct_support_count === 1)) {
                    this.showDeviceInPanel(this._primaryDevice);
                }
                else {
                    // One device, not marked primary, but has accurate reporting (not sure this will ever happen).
                    if (this._devices.length === 1 && pct_support_count === 1) {
                        this.showDeviceInPanel(this._devices[0]);
                    }
                    else if (this._devices.length > 0) {
                        // Show a summary
                        let labelText = "";
                        if (this.labelinfo !== "nothing") {
                            let num = 0;

                            for (let i = 0; i < this._devices.length; i++) {
                                let [, , , , , percentage, , battery_level, seconds] = this._devices[i];

                                // Skip devices without accurate reporting
                                if (!PowerUtils.reportsPreciseLevels(battery_level)) {
                                    continue;
                                }

                                // Only number them if we'll have multiple items
                                if (pct_support_count > 1) {
                                    labelText += (num++) + ': ';
                                }

                                if (this.labelinfo == "time" && seconds !== 0) {
                                    let time = Math.round(seconds / 60);
                                    let minutes = time % 60;
                                    let hours = Math.floor(time / 60);
                                    labelText += C_("time of battery remaining", "%d:%02d").format(hours, minutes);
                                }
                                else if (this.labelinfo == "percentage" || (this.labelinfo == "percentage_time" && seconds === 0)) {
                                    labelText += C_("percent of battery remaining", "%d%%").format(Math.round(percentage));
                                }
                                else if (this.labelinfo == "percentage_time") {
                                    let time = Math.round(seconds / 60);
                                    let minutes = Math.floor(time % 60);
                                    let hours = Math.floor(time / 60);
                                    labelText += C_("percent of battery remaining", "%d%%").format(Math.round(percentage)) + " (" +
                                        C_("time of battery remaining", "%d:%02d").format(hours, minutes) + ")";
                                }

                                // Only add a gap if we have remaining valid devices to show.
                                if (num < pct_support_count) {
                                    labelText += '  ';
                                }
                            }
                        }

                        this.set_applet_tooltip(devices_stats.join(", "));
                        this.set_applet_label(labelText);
                        let icon = this._proxy.Icon;
                        if (icon) {
                            if (icon != this.panel_icon_name) {
                                this.panel_icon_name = icon;
                                this.set_applet_icon_symbolic_name('xsi-battery-level-100');
                                let gicon = Gio.icon_new_for_string(icon);
                                this._applet_icon.gicon = gicon;
                            }
                        }
                        else {
                            if (this.panel_icon_name != 'xsi-battery-level-100') {
                                this.panel_icon_name = 'xsi-battery-level-100';
                                this.set_applet_icon_symbolic_name('xsi-battery-level-100');
                            }
                        }
                    }
                    else {
                        // If there are no battery devices, show brightness info or disable the applet
                        this.set_applet_label("");
                        if (this.brightness.actor.visible) {
                            // Show the brightness info
                            this.set_applet_tooltip(_("Brightness"));
                            this.panel_icon_name = 'xsi-display-brightness';
                            this.set_applet_icon_symbolic_name('xsi-display-brightness');
                        }
                        else if (this.keyboard.actor.visible) {
                            // Show the brightness info
                            this.set_applet_tooltip(_("Keyboard backlight"));
                            this.panel_icon_name = 'xsi-keyboard-brightness';
                            this.set_applet_icon_symbolic_name('xsi-keyboard-brightness');
                        }
                        else {
                            // Disable the applet
                            this.set_applet_enabled(false);
                        }
                    }
                }
            });
        });
    }

    on_applet_removed_from_panel() {
        Main.systrayManager.unregisterTrayIconReplacement(this.metadata.uuid);

        // Stop UPower replies from landing on a destroyed applet.
        this._cancellable.cancel();

        // Drop the labelinfo/showmulti bindings, which would otherwise keep
        // calling _devicesChanged() on the removed instance.
        this.settings.finalize();

        if (this.csd_power_watch_id) {
            Gio.bus_unwatch_name(this.csd_power_watch_id);
            this.csd_power_watch_id = 0;
        }

        // Signals on objects that outlive the applet (global.settings, the
        // LoginManager singleton and the csd-power proxies) keep the applet
        // alive and fire again after a reload, so every handler added in the
        // constructor has to go.
        if (this._panelEditModeId) {
            global.settings.disconnect(this._panelEditModeId);
            this._panelEditModeId = 0;
        }

        if (this._deviceAliasesId) {
            global.settings.disconnect(this._deviceAliasesId);
            this._deviceAliasesId = 0;
        }

        if (this._sleepId) {
            this._loginManager.disconnect(this._sleepId);
            this._sleepId = 0;
        }

        if (this._ambientSettingId) {
            this._csdSettings.disconnect(this._ambientSettingId);
            this._ambientSettingId = 0;
        }

        if (this._proxyPropsId) {
            this._proxy.disconnect(this._proxyPropsId);
            this._proxyPropsId = 0;
        }

        if (this._proxyDevicesId) {
            this._proxy.disconnectSignal(this._proxyDevicesId);
            this._proxyDevicesId = 0;
        }

        if (this._brightnessPropsId) {
            this.brightness.proxy.disconnect(this._brightnessPropsId);
            this._brightnessPropsId = 0;
        }

        if (this._profilesProxy && this._proxyId) {
            this._profilesProxy.disconnect(this._proxyId);
            this._proxyId = 0;
        }
    }
}

function main(metadata, orientation, panel_height, instanceId) {
    return new CinnamonPowerApplet(metadata, orientation, panel_height, instanceId);
}

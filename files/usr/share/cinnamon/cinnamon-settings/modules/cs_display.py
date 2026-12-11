#!/usr/bin/python3

from bin.SettingsWidgets import SidePage
from bin import util
from xapp.GSettingsWidgets import *
from gi.repository import Gio, GLib, Gtk

X11_FRACTIONAL_FEATURE = "x11-randr-fractional-scaling"

class Module:
    name = "display"
    comment = _("Manage display settings")
    category = "hardware"

    def __init__(self, content_box):
        keywords = _("display, screen, monitor, layout, resolution, dual, lcd, hidpi")
        self.sidePage = SidePage(_("Display"), "cs-display", keywords, content_box, 650, module=self)
        self.display_c_widget = None

    def on_module_selected(self):
        if not self.loaded:
            print("Loading Display module")

            self.sidePage.stack = SettingsStack()
            self.sidePage.add_widget(self.sidePage.stack)

            page = SettingsPage()
            self.sidePage.stack.add_titled(page, "layout", _("Layout"))

            try:
                settings = page.add_section(_("Layout"))

                widget = SettingsWidget()
                widget.set_border_width(0)
                widget.set_margin_start(0)
                widget.set_margin_end(0)

                content = self.sidePage.content_box.c_manager.get_c_widget("display")
                widget.pack_start(content, True, True, 0)

                self.display_c_widget = content
                settings.add_row(widget)
                widget.get_parent().set_activatable(False)

            except Exception as detail:
                print(detail)

            page = SettingsPage()
            self.sidePage.stack.add_titled(page, "settings", _("Settings"))
            settings = page.add_section(_("Settings"))

            switch = GSettingsSwitch(_("Disable automatic screen rotation"), "org.cinnamon.settings-daemon.peripherals.touchscreen", "orientation-lock")
            switch.set_tooltip_text(_("Select this option to disable automatic screen rotation on hardware equipped with supported accelerometers."))
            settings.add_row(switch)

            if util.get_session_type() == "wayland" and self.muffin_has_hdr():
                self.add_hdr_section(page)

            if util.get_session_type() != "wayland":
                switch = Switch(_("Enable fractional scaling controls (experimental)"))
                switch.set_tooltip_text(_("Select this option to display additional layout controls for per-monitor scaling."))
                settings.add_row(switch)
                self.fractional_switch = switch.content_widget

                self.muffin_settings = Gio.Settings(schema_id="org.cinnamon.muffin")
                self.experimental_features_changed(self.muffin_settings, "experimental-features")
                self.muffin_settings.connect("changed::experimental-features", self.experimental_features_changed)
                self.fractional_switch.connect("notify::active", self.fractional_switch_toggled)

                scale_mode_options = [["scale-up",      _("Scale content up"  )],
                                      ["scale-ui-down", _("Scale content down")]]

                widget = GSettingsComboBox(_("Fractional scaling mode"), "org.cinnamon.muffin.x11", "fractional-scale-mode", scale_mode_options)
                settings.add_reveal_row(widget, "org.cinnamon.muffin", "experimental-features", [], lambda val, vals: X11_FRACTIONAL_FEATURE in val)

    def muffin_has_hdr(self):
        source = Gio.SettingsSchemaSource.get_default()
        schema = source.lookup("org.cinnamon.muffin", True) if source else None
        return schema is not None and schema.has_key("hdr-monitors")

    def add_hdr_section(self, page):
        section = page.add_section(_("HDR"))
        section.add_row(HdrMonitorSwitches())

        slider = GSettingsRange(_("Brightness of SDR content"),
                                "org.cinnamon.muffin", "hdr-sdr-white",
                                _("Dimmer"), _("Brighter"), 80, 600, 1,
                                show_value=True, units="cd/m²", digits=0)
        slider.set_tooltip_text(_("How bright regular (SDR) windows and the desktop are shown "
                                  "on monitors in HDR. 203 cd/m² is the reference level."))
        section.add_reveal_row(slider, "org.cinnamon.muffin", "hdr-monitors", [],
                               lambda value, values: len(value) > 0)

    def experimental_features_changed(self, settings, key):
        self.fractional_switch.freeze_notify()

        features = self.muffin_settings.get_strv("experimental-features")
        self.fractional_switch.set_active(X11_FRACTIONAL_FEATURE in features)

        self.fractional_switch.thaw_notify()

    def fractional_switch_toggled(self, switch, pspec):
        features = self.muffin_settings.get_strv("experimental-features")
        features = [f for f in features if f != X11_FRACTIONAL_FEATURE]

        if switch.get_active():
            features.append(X11_FRACTIONAL_FEATURE)

        self.muffin_settings.set_strv("experimental-features", features)

    def on_navigate_out_of_module(self):
        if self.display_c_widget:
            self.display_c_widget.hide()


# HDR is set per monitor: Muffin tells which monitors can do it through
# DisplayConfig, and drives the ones listed in hdr-monitors in HDR.
class HdrMonitorSwitches(Gtk.Box):
    def __init__(self):
        super().__init__(orientation=Gtk.Orientation.VERTICAL)
        self.settings = Gio.Settings(schema_id="org.cinnamon.muffin")
        self.switches = {}
        self.display_config = None

        self.settings.connect("changed::hdr-monitors", self.on_hdr_monitors_changed)
        Gio.DBusProxy.new_for_bus(Gio.BusType.SESSION,
                                  Gio.DBusProxyFlags.DO_NOT_LOAD_PROPERTIES, None,
                                  "org.cinnamon.Muffin.DisplayConfig",
                                  "/org/cinnamon/Muffin/DisplayConfig",
                                  "org.cinnamon.Muffin.DisplayConfig",
                                  None, self.on_display_config_proxy)

    def on_display_config_proxy(self, source, result):
        try:
            self.display_config = Gio.DBusProxy.new_for_bus_finish(result)
        except GLib.Error as e:
            print(f"HDR: DisplayConfig unavailable: {e.message}")
            return

        self.display_config.connect("g-signal", self.on_display_config_signal)
        self.refresh()

    def on_display_config_signal(self, proxy, sender, signal, parameters):
        if signal == "MonitorsChanged":
            self.refresh()

    def refresh(self):
        self.display_config.call("GetCurrentState", None, Gio.DBusCallFlags.NONE, -1, None,
                                 self.on_current_state)

    def on_current_state(self, proxy, result):
        try:
            state = proxy.call_finish(result).unpack()
        except GLib.Error as e:
            print(f"HDR: GetCurrentState failed: {e.message}")
            return

        monitors = []
        for spec, _modes, properties in state[1]:
            if properties.get("is-hdr-capable", False):
                connector, vendor, product, serial = spec
                name = properties.get("display-name", connector)
                monitors.append((f"{vendor}:{product}:{serial}", name))

        self.build_switches(monitors)

    def build_switches(self, monitors):
        for child in self.get_children():
            child.destroy()
        self.switches = {}

        if not monitors:
            label = SettingsLabel(_("No connected monitor supports HDR."))
            label.set_sensitive(False)
            widget = SettingsWidget()
            widget.pack_start(label, False, False, 0)
            self.pack_start(widget, False, True, 0)
            self.show_all()
            return

        enabled = self.settings.get_strv("hdr-monitors")
        for i, (monitor_id, name) in enumerate(monitors):
            if i > 0:
                self.pack_start(Gtk.Separator(orientation=Gtk.Orientation.HORIZONTAL),
                                False, True, 0)

            if len(monitors) == 1:
                label = _("Enable HDR")
            else:
                # Translators: %s is the name of a monitor
                label = _("Enable HDR on %s") % name

            switch = Switch(label, tooltip=_("Show this monitor in high dynamic range (HDR10). "
                                             "The screen goes blank for a moment while the "
                                             "change is applied."))
            switch.content_widget.set_active(monitor_id in enabled)
            switch.content_widget.connect("notify::active", self.on_switch_toggled, monitor_id)
            self.switches[monitor_id] = switch.content_widget
            self.pack_start(switch, False, True, 0)

        self.show_all()

    def on_switch_toggled(self, widget, pspec, monitor_id):
        enabled = list(self.settings.get_strv("hdr-monitors"))
        if widget.get_active() and monitor_id not in enabled:
            enabled.append(monitor_id)
        elif not widget.get_active() and monitor_id in enabled:
            enabled.remove(monitor_id)
        else:
            return
        self.settings.set_strv("hdr-monitors", enabled)

    def on_hdr_monitors_changed(self, settings, key):
        enabled = settings.get_strv(key)
        for monitor_id, widget in self.switches.items():
            if widget.get_active() != (monitor_id in enabled):
                widget.set_active(monitor_id in enabled)

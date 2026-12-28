#!/usr/bin/python3

from gi.repository import Gtk, Gdk, Gio, GLib, GObject
from bin import util

print("KeybindingWidgets session type: %s" % util.get_session_type())

# GTK 3 may lack names for newer XKB keysyms.
SELECTIVE_SCREENSHOT_KEYVAL = 0x1008127a
SELECTIVE_SCREENSHOT_NAME = "XF86SelectiveScreenshot"


def selective_screenshot_label(accel_string):
    if accel_string.endswith(SELECTIVE_SCREENSHOT_NAME):
        modifiers = accel_string[:-len(SELECTIVE_SCREENSHOT_NAME)]
        key, mods = Gtk.accelerator_parse(modifiers + "End")
        label = Gtk.accelerator_get_label(key, mods)
        return label.removesuffix(Gtk.accelerator_get_label(key, Gdk.ModifierType(0))) + SELECTIVE_SCREENSHOT_NAME
    return None


TEACH_OSD_ICON = "xsi-keyboard-shortcuts-symbolic"
TEACH_OSD_TIMEOUT_MS = 10000

_cinnamon_proxy = None

def _on_cinnamon_proxy_ready(obj, result, data=None):
    global _cinnamon_proxy
    try:
        _cinnamon_proxy = Gio.DBusProxy.new_for_bus_finish(result)
    except GLib.Error as e:
        print(f"KeybindingWidgets could not establish proxy for org.Cinnamon: {e}")

def _ensure_cinnamon_proxy():
    if _cinnamon_proxy is not None:
        return

    Gio.DBusProxy.new_for_bus(Gio.BusType.SESSION,
                              Gio.DBusProxyFlags.DO_NOT_LOAD_PROPERTIES | Gio.DBusProxyFlags.DO_NOT_CONNECT_SIGNALS,
                              None, "org.Cinnamon", "/org/Cinnamon", "org.Cinnamon",
                              None, _on_cinnamon_proxy_ready, None)

def _call_cinnamon(method, args=None):
    if _cinnamon_proxy is None or _cinnamon_proxy.get_name_owner() is None:
        return

    _cinnamon_proxy.call(method, args, Gio.DBusCallFlags.NO_AUTO_START, -1, None, None)

# Clicking a second keybinding widget starts its teach (and OSD) before the
# first one sees focus-out, so only the latest owner may hide the OSD and
# restore tooltips.
_teach_owner = None
_suppressed_tooltips = []

# On Wayland, GDK records the seat grab on the toplevel and any popup mapped
# afterwards, including a tooltip, takes an xdg_popup grab that steals the
# keyboard from the teach.
def _suppress_tooltips(widget, data=None):
    if widget.get_has_tooltip():
        widget.set_has_tooltip(False)
        _suppressed_tooltips.append(widget)

    if isinstance(widget, Gtk.Container):
        widget.forall(_suppress_tooltips)

def _restore_tooltips():
    for widget in _suppressed_tooltips:
        widget.set_has_tooltip(True)

    del _suppressed_tooltips[:]

FORBIDDEN_UNMODDED_KEYVALS = [
    Gdk.KEY_Home,
    Gdk.KEY_Left,
    Gdk.KEY_Up,
    Gdk.KEY_Right,
    Gdk.KEY_Down,
    Gdk.KEY_Page_Up,
    Gdk.KEY_Page_Down,
    Gdk.KEY_End,
    Gdk.KEY_Tab,
    Gdk.KEY_Return,
    Gdk.KEY_space,
    Gdk.KEY_Mode_switch,
    Gdk.KEY_KP_0, # numerics currently are recognized only as _End, _Down, etc.. with or without numlock
    Gdk.KEY_KP_1, # Gdk checks numlock and parses out the correct key, but this could change, so list
    Gdk.KEY_KP_2, # these numerics anyhow. (This may differ depending on kb layouts, locales, etc.. but
    Gdk.KEY_KP_3, # I didn't thoroughly check.)
    Gdk.KEY_KP_4,
    Gdk.KEY_KP_5,
    Gdk.KEY_KP_6,
    Gdk.KEY_KP_7,
    Gdk.KEY_KP_8,
    Gdk.KEY_KP_9,
    Gdk.KEY_KP_End,
    Gdk.KEY_KP_Down,
    Gdk.KEY_KP_Next,
    Gdk.KEY_KP_Left,
    Gdk.KEY_KP_Begin,
    Gdk.KEY_KP_Right,
    Gdk.KEY_KP_Home,
    Gdk.KEY_KP_Up,
    Gdk.KEY_KP_Prior,
    Gdk.KEY_KP_Insert,
    Gdk.KEY_KP_Delete,
    Gdk.KEY_KP_Add,
    Gdk.KEY_KP_Subtract,
    Gdk.KEY_KP_Multiply,
    Gdk.KEY_KP_Divide,
    Gdk.KEY_KP_Enter,
    Gdk.KEY_Num_Lock
]

# Keys that can never be used in a shortcut at all (regardless of modifiers),
# paired with the reason shown to the user. (keyval, explanation)
FORBIDDEN_KEYVALS = [
    (Gdk.KEY_Caps_Lock,
     _("Caps Lock cannot be used in a keyboard shortcut - pressing it always "
       "toggles the Caps Lock state. You can configure this key to switch "
       "keyboard layouts in the XKB Options tab.")),
]

class ButtonKeybinding(Gtk.TreeView):
    __gsignals__ = {
        'accel-edited': (GObject.SignalFlags.RUN_LAST, None, (str, str)),
        'accel-cleared': (GObject.SignalFlags.RUN_LAST, None, ())
    }

    __gproperties__ = {
        "accel-string": (str,
                         "accelerator string",
                         "Parseable accelerator string",
                         None,
                         GObject.ParamFlags.READWRITE)
    }

    def __init__(self, position=0, **kwargs):
        super(ButtonKeybinding, self).__init__(**kwargs)
        self.position = position

        self.set_headers_visible(False)
        self.set_enable_search(False)
        self.set_hover_selection(True)
        self.set_tooltip_text(CellRendererKeybinding.TOOLTIP_TEXT)

        self.entry_store = None
        self.accel_string = ""
        self.keybinding_cell = CellRendererKeybinding(a_widget=self)
        self.keybinding_cell.set_alignment(.5,.5)
        self.keybinding_cell.connect('accel-edited', self.on_cell_edited)
        self.keybinding_cell.connect('accel-cleared', self.on_cell_cleared)

        col = Gtk.TreeViewColumn("binding", self.keybinding_cell, accel_string=0)
        col.set_alignment(.5)

        self.append_column(col)

        self.keybinding_cell.set_property('editable', True)

        self.load_model()

        self.connect("focus-out-event", self.on_focus_lost)

    def on_cell_edited(self, cell, path, accel_string, accel_label):
        self.accel_string = accel_string
        self.emit("accel-edited", accel_string, accel_label)
        self.load_model()

    def on_cell_cleared(self, cell, path):
        self.accel_string = ""
        self.emit("accel-cleared")
        self.load_model()

    def on_focus_lost(self, widget, event):
        self.get_selection().unselect_all()

    def load_model(self):
        if self.entry_store:
            self.entry_store.clear()

        self.entry_store = Gtk.ListStore(str) # Accel string
        self.entry_store.append((self.accel_string,))

        self.set_model(self.entry_store)

    def do_get_property(self, prop):
        if prop.name == 'accel-string':
            return self.accel_string
        else:
            raise AttributeError(f'unknown property {prop.name}')

    def do_set_property(self, prop, value):
        if prop.name == 'accel-string':
            if value != self.accel_string:
                self.accel_string = value
                self.keybinding_cell.set_value(value)
        else:
            raise AttributeError(f'unknown property {prop.name}')

    def get_accel_string(self):
        return self.accel_string

    def set_accel_string(self, accel_string):
        self.accel_string = accel_string
        self.load_model()


class CellRendererKeybinding(Gtk.CellRendererText):
    __gsignals__ = {
        'accel-edited': (GObject.SignalFlags.RUN_LAST, None, (str, str, str)),
        'accel-cleared': (GObject.SignalFlags.RUN_LAST, None, (str,))
    }

    __gproperties__ = {
        "accel-string": (str,
                         "accelerator string",
                         "Parseable accelerator string",
                         None,
                         GObject.ParamFlags.READWRITE)
    }

    # l10n constants - get them translated here so they use Cinnamon's gettext context
    TOOLTIP_TEXT = _("Click to assign or modify an accelerator key.")
    TEACH_TEXT = "%s\n%s" % (_("Press Escape or click again to cancel the operation."),
                             _("Press Backspace to clear the existing keybinding."))
    UNASSIGNED = _("unassigned")
    PICK_AN_ACCELERATOR = _("Pick an accelerator")
    MSG = _("\nThis key combination, \'<b>%s</b>\' should not be used because it would become impossible to type using this key. ")
    MSG += _("Please try again using a modifier key such as Control, Alt or Super (Windows key).\n\n")
    MSG += _("Continue only if you are certain this is what you want, otherwise press cancel.\n")
    CANCEL = _("Cancel")
    CONTINUE = _("Continue")

    def __init__(self, a_widget, accel_string=None):
        super(CellRendererKeybinding, self).__init__()
        self.connect("editing-started", self.editing_started)
        self.release_event_id = 0
        self.press_event_id = 0
        self.focus_id = 0

        self.a_widget = a_widget
        self.accel_string = accel_string

        self.path = None
        self.press_event = None
        self.teaching = False
        self.default_value = True
        self.text_string = ""
        self.seat = None
        self.keyboard = None

        _ensure_cinnamon_proxy()
        self.update_label()

    def do_get_property(self, prop):
        if prop.name == 'accel-string':
            return self.accel_string
        else:
            raise AttributeError(f'unknown property {prop.name}')

    def do_set_property(self, prop, value):
        if prop.name == 'accel-string':
            if value != self.accel_string:
                self.accel_string = value
                self.update_label()
        else:
            raise AttributeError(f'unknown property {prop.name}')

    def update_label(self):
        text = CellRendererKeybinding.UNASSIGNED if self.default_value else self.text_string
        if self.accel_string:
            restore_atab = False
            restore_keyboard = False

            valid = self.accel_string
            if "Above_Tab" in valid:
                restore_atab = True
                valid = valid.replace("Above_Tab", "grave")
            # XF86Keyboard isn't recognized by accelerator_parse(), nor does Gdk.KEY_Keyboard
            # return a useful label by accelerator_get_label() (it returns the hex value of
            # that constant as a string - '0x1008ffb3').
            #
            # Parse some other key instead so we can at least get the modifiers right,
            # then restore 'Keyboard'.
            if "XF86Keyboard" in valid:
                restore_keyboard = True
                valid = valid.replace("XF86Keyboard", "End")
            fallback_label = selective_screenshot_label(valid)
            if fallback_label is not None:
                text = fallback_label
            else:
                key, codes, mods = Gtk.accelerator_parse_with_keycode(valid)
                if codes is not None and len(codes) > 0:
                    text = Gtk.accelerator_get_label_with_keycode(None, key, codes[0], mods)
            if restore_atab:
                text = text.replace("`", "AboveTab")
            elif restore_keyboard:
                text = text.replace("End", "Keyboard")

        self.set_property("text", text)

    def set_value(self, accel_string=None):
        self.set_property("accel-string", accel_string)

    def editing_started(self, renderer, editable, path):
        if not self.teaching:
            self.path = path

            if util.get_session_type() == "x11":
                device = Gtk.get_current_event_device()
                if device.get_source() == Gdk.InputSource.KEYBOARD:
                    self.keyboard = device
                else:
                    self.keyboard = device.get_associated_device()

                self.keyboard.grab(self.a_widget.get_window(), Gdk.GrabOwnership.WINDOW, False,
                                   Gdk.EventMask.KEY_PRESS_MASK | Gdk.EventMask.KEY_RELEASE_MASK,
                                   None, Gdk.CURRENT_TIME)
            else:
                display = self.a_widget.get_display()
                self.seat = display.get_default_seat()

                # GTK only requests a compositor shortcut inhibit for keyboard-only grabs,
                # without it Cinnamon's own bindings (like Super for the menu) still fire.
                grab_status = self.seat.grab(
                    self.a_widget.get_window(),
                    Gdk.SeatCapabilities.KEYBOARD,
                    False,
                    None,
                    None,
                    None
                )

                if grab_status != Gdk.GrabStatus.SUCCESS:
                    print(f"Warning: Keyboard grab failed with status: {grab_status}")

            self.show_teach_osd()
            editable.set_text(CellRendererKeybinding.PICK_AN_ACCELERATOR)
            self.accel_editable = editable

            self.release_event_id = self.accel_editable.connect( "key-release-event", self.on_key_release )
            self.press_event_id = self.accel_editable.connect( "key-press-event", self.on_key_press )
            self.focus_id = self.accel_editable.connect( "focus-out-event", self.on_focus_out )
            self.teaching = True
        else:
            self.ungrab()
            self.update_label()
            self.teaching = False

    def on_focus_out(self, widget, event):
        self.teaching = False
        self.ungrab()

    def on_key_press(self, widget, event):
        if self.teaching:
            self.press_event = event.copy()
            return True

        return False

    def on_key_release(self, widget, event):
        self.ungrab()
        self.teaching = False

        if self.press_event is None:
            return True
        event = self.press_event

        display = widget.get_display()

        keyval = 0
        group = event.group
        accel_mods = event.state

        # HACK: we don't want to use SysRq as a keybinding (but we do
        # want Alt+Print), so we avoid translation from Alt+Print to SysRq

        if event.keyval == Gdk.KEY_Sys_Req and \
           ((accel_mods & Gdk.ModifierType.MOD1_MASK) != 0):
            keyval = Gdk.KEY_Print
            consumed_modifiers = 0
        else:
            keymap = Gdk.Keymap.get_for_display(display)
            group_mask_disabled = False
            shift_group_mask = 0

            shift_group_mask = keymap.get_modifier_mask(Gdk.ModifierIntent.SHIFT_GROUP)

            retval, keyval, effective_group, level, consumed_modifiers = \
                keymap.translate_keyboard_state(event.hardware_keycode, accel_mods, group)

            if group_mask_disabled:
                effective_group = 1

            if consumed_modifiers:
                consumed_modifiers &= ~shift_group_mask

        accel_key = Gdk.keyval_to_lower(keyval)
        if accel_key == Gdk.KEY_ISO_Left_Tab:
            accel_key = Gdk.KEY_Tab

        accel_mods &= Gtk.accelerator_get_default_mod_mask()

        # Some keys can never serve as a shortcut no matter the modifiers (e.g.
        # Caps Lock always toggles its own lock state). Reject them outright and
        # tell the user why.
        forbidden_msg = next((msg for kv, msg in FORBIDDEN_KEYVALS if kv == keyval), None)
        if forbidden_msg is not None:
            dialog = Gtk.MessageDialog(None,
                                       Gtk.DialogFlags.DESTROY_WITH_PARENT,
                                       Gtk.MessageType.WARNING,
                                       Gtk.ButtonsType.CLOSE,
                                       None)
            dialog.set_markup(forbidden_msg)
            dialog.show_all()
            dialog.run()
            dialog.destroy()

            self.update_label()
            self.teaching = False
            self.path = None
            self.press_event = None
            return True

        if accel_mods == 0:
            if accel_key == Gdk.KEY_Escape:
                self.update_label()
                self.teaching = False
                self.path = None
                self.press_event = None
                return True
            elif accel_key == Gdk.KEY_BackSpace:
                self.teaching = False
                self.press_event = None
                self.set_value(None)
                self.emit("accel-cleared", self.path)
                self.path = None
                return True

        accel_string = Gtk.accelerator_name_with_keycode(None, accel_key, event.hardware_keycode, Gdk.ModifierType(accel_mods))
        accel_label = Gtk.accelerator_get_label_with_keycode(None, accel_key, event.hardware_keycode, Gdk.ModifierType(accel_mods))

        if accel_key == SELECTIVE_SCREENSHOT_KEYVAL and accel_string.endswith("0x1008127a"):
            accel_string = accel_string.removesuffix("0x1008127a") + SELECTIVE_SCREENSHOT_NAME
            accel_label = selective_screenshot_label(accel_string)

        # print("accel_mods: %d, keyval: %d, Storing %s as %s" % (accel_mods, keyval, accel_label, accel_string))

        if (accel_mods == 0 or accel_mods == Gdk.ModifierType.SHIFT_MASK) and event.hardware_keycode != 0 and self.default_value:
            if ((keyval >= Gdk.KEY_a                    and keyval <= Gdk.KEY_z)
                or  (keyval >= Gdk.KEY_A                    and keyval <= Gdk.KEY_Z)
                or  (keyval >= Gdk.KEY_0                    and keyval <= Gdk.KEY_9)
                or  (keyval >= Gdk.KEY_kana_fullstop        and keyval <= Gdk.KEY_semivoicedsound)
                or  (keyval >= Gdk.KEY_Arabic_comma         and keyval <= Gdk.KEY_Arabic_sukun)
                or  (keyval >= Gdk.KEY_Serbian_dje          and keyval <= Gdk.KEY_Cyrillic_HARDSIGN)
                or  (keyval >= Gdk.KEY_Greek_ALPHAaccent    and keyval <= Gdk.KEY_Greek_omega)
                or  (keyval >= Gdk.KEY_hebrew_doublelowline and keyval <= Gdk.KEY_hebrew_taf)
                or  (keyval >= Gdk.KEY_Thai_kokai           and keyval <= Gdk.KEY_Thai_lekkao)
                or  (keyval >= Gdk.KEY_Hangul               and keyval <= Gdk.KEY_Hangul_Special)
                or  (keyval >= Gdk.KEY_Hangul_Kiyeog        and keyval <= Gdk.KEY_Hangul_J_YeorinHieuh)
                    or  keyval in FORBIDDEN_UNMODDED_KEYVALS):
                dialog = Gtk.MessageDialog(None,
                                           Gtk.DialogFlags.DESTROY_WITH_PARENT,
                                           Gtk.MessageType.WARNING,
                                           Gtk.ButtonsType.NONE,
                                           None)
                button = dialog.add_button(CellRendererKeybinding.CANCEL, Gtk.ResponseType.CANCEL)
                button = dialog.add_button(CellRendererKeybinding.CONTINUE, Gtk.ResponseType.OK)
                dialog.set_default_response(Gtk.ResponseType.CANCEL)
                button.get_style_context().add_class(Gtk.STYLE_CLASS_DESTRUCTIVE_ACTION)
                dialog.set_default_size(400, 200)
                dialog.set_markup(CellRendererKeybinding.MSG % accel_label)
                dialog.show_all()
                response = dialog.run()
                dialog.destroy()
                if response != Gtk.ResponseType.OK:
                    return True

        self.press_event = None
        self.set_value(accel_string)
        self.emit("accel-edited", self.path, accel_string, accel_label)
        self.path = None

        return True

    def show_teach_osd(self):
        global _teach_owner

        if _teach_owner is None:
            _suppress_tooltips(self.a_widget.get_toplevel())
        _teach_owner = self

        params = {
            "icon": GLib.Variant("s", TEACH_OSD_ICON),
            "label": GLib.Variant("s", CellRendererKeybinding.TEACH_TEXT),
            "timeout": GLib.Variant("i", TEACH_OSD_TIMEOUT_MS)
        }

        _call_cinnamon("ShowOSD", GLib.Variant("(a{sv})", (params,)))

    def hide_teach_osd(self):
        global _teach_owner

        if _teach_owner is not self:
            return

        _teach_owner = None
        _restore_tooltips()
        _call_cinnamon("HideOSD")

    def ungrab(self):
        self.hide_teach_osd()

        if util.get_session_type() == "x11":
            if self.keyboard is not None:
                self.keyboard.ungrab(Gdk.CURRENT_TIME)
                self.keyboard = None
        else:
            if self.seat is not None:
                self.seat.ungrab()
                self.seat = None
        if self.release_event_id > 0:
            self.accel_editable.disconnect(self.release_event_id)
            self.release_event_id = 0
        if self.press_event_id > 0:
            self.accel_editable.disconnect(self.press_event_id)
            self.press_event_id = 0
        if self.focus_id > 0:
            self.accel_editable.disconnect(self.focus_id)
            self.focus_id = 0
        try:
            self.accel_editable.editing_done()
            self.accel_editable.remove_widget()
        except:
            pass

#!/usr/bin/python3

import gi

gi.require_version("Gtk", "3.0")
from gi.repository import GLib, Gtk

from bin.SettingsWidgets import SidePage
from xapp.GSettingsWidgets import (
    GSettingsSpinButton,
    GSettingsSwitch,
    SettingsLabel,
    SettingsPage,
)

SCHEMA = "org.cinnamon"
SMART_KEY = "run-dialog-smart-completion"
MAX_RESULTS_KEY = "run-dialog-max-results"
SHOW_FAVORITES_KEY = "run-dialog-show-favorites"

SMART_DEP_KEY = f"{SCHEMA}/{SMART_KEY}"


class Module:  # pylint: disable=too-few-public-methods
    # "_" is installed as a builtin by gettext.install() in cinnamon-settings.py
    # pylint: disable=undefined-variable
    name = "run_dialog"
    comment = _("Configure the run dialog (Alt+F2)")
    category = "prefs"

    def __init__(self, content_box):
        keywords = _("run, command, alt+f2, launcher, completion")
        # cinnamon-settings.py reads module.sidePage, so the name is fixed
        self.sidePage = SidePage(  # pylint: disable=invalid-name
            _("Run Dialog"), "utilities-terminal", keywords, content_box, module=self
        )

    def on_module_selected(self):
        if not self.loaded:
            print("Loading Run Dialog module")

            page = SettingsPage()
            self.sidePage.add_widget(page)

            section = page.add_section(_("Run Dialog"))
            switch = GSettingsSwitch(_("Smart completion"), SCHEMA, SMART_KEY)
            switch.set_tooltip_text(
                _("Suggest installed applications and commands while you type")
            )
            _add_subtitle(
                switch,
                _(
                    "Change the behaviour by suggesting installed applications "
                    "and commands while you type."
                ),
            )
            section.add_row(switch)

            section = page.add_section(_("Smart Completion"))
            spin = GSettingsSpinButton(
                _("Maximum number of suggestions"),
                SCHEMA,
                MAX_RESULTS_KEY,
                "",
                1,
                200,
                1,
                10,
                dep_key=SMART_DEP_KEY,
            )
            _add_subtitle(
                spin,
                _(
                    "Higher numbers can make typing in the run dialog feel slower. Default: 10."
                ),
            )
            section.add_row(spin)

            favorites = GSettingsSwitch(
                _("Show favorites"), SCHEMA, SHOW_FAVORITES_KEY, dep_key=SMART_DEP_KEY
            )
            _add_subtitle(
                favorites,
                _(
                    "Show your favorite applications when the run dialog opens, "
                    "and list the favorites that match first while you type."
                ),
            )
            section.add_row(favorites)


def _add_subtitle(widget, text):
    """Put a dimmed, smaller description under the label of an xapp settings row."""
    title = widget.label
    widget.remove(title)

    subtitle = SettingsLabel()
    subtitle.set_markup(f"<small>{GLib.markup_escape_text(text)}</small>")
    subtitle.get_style_context().add_class("dim-label")

    labels = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=2)
    labels.set_valign(Gtk.Align.CENTER)
    labels.pack_start(title, False, False, 0)
    labels.pack_start(subtitle, False, False, 0)

    widget.pack_start(labels, True, True, 0)
    widget.reorder_child(labels, 0)

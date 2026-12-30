#!/usr/bin/python3

from bin.SettingsWidgets import SidePage
from xapp.GSettingsWidgets import *

SCHEMA = "org.cinnamon"
SMART_KEY = "run-dialog-smart-completion"
MAX_RESULTS_KEY = "run-dialog-max-results"
SHOW_FAVORITES_KEY = "run-dialog-show-favorites"

SMART_DEP_KEY = "%s/%s" % (SCHEMA, SMART_KEY)


class Module:
    name = "run_dialog"
    comment = _("Configure the run dialog (Alt+F2)")
    category = "prefs"

    def __init__(self, content_box):
        keywords = _("run, command, alt+f2, launcher, completion")
        sidePage = SidePage(
            _("Run Dialog"), "utilities-terminal", keywords, content_box, module=self
        )
        self.sidePage = sidePage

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
                    "Change the behaviour by suggesting installed applications and commands while you type."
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
    subtitle.set_markup("<small>%s</small>" % GLib.markup_escape_text(text))
    subtitle.get_style_context().add_class("dim-label")

    labels = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=2)
    labels.set_valign(Gtk.Align.CENTER)
    labels.pack_start(title, False, False, 0)
    labels.pack_start(subtitle, False, False, 0)

    widget.pack_start(labels, True, True, 0)
    widget.reorder_child(labels, 0)

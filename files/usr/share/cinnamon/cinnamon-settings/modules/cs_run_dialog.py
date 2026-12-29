#!/usr/bin/python3

from bin.SettingsWidgets import SidePage
from xapp.GSettingsWidgets import *

SCHEMA = "org.cinnamon"
SMART_KEY = "run-dialog-smart-completion"
MAX_RESULTS_KEY = "run-dialog-max-results"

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

            section = page.add_section(
                _("Run Dialog"),
                _(
                    "Smart completion suggests installed applications and commands while you type. "
                    "When it is off, the run dialog completes file names with Tab only."
                ),
            )
            switch = GSettingsSwitch(_("Smart completion"), SCHEMA, SMART_KEY)
            switch.set_tooltip_text(
                _("Suggest installed applications and commands while you type")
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
            section.add_row(spin)
            section.add_row(
                NoteRow(
                    _(
                        "Each suggestion is drawn with its icon every time you type a letter. "
                        "Higher numbers can make typing in the run dialog feel slower and push "
                        "the best matches out of view. Numbers above 100 are rarely useful."
                    ),
                    dep_key=SMART_DEP_KEY,
                )
            )


class NoteRow(SettingsWidget):
    def __init__(self, text, dep_key=None):
        super(NoteRow, self).__init__(dep_key=dep_key)

        label = SettingsLabel(text)
        label.get_style_context().add_class("dim-label")
        label.set_xalign(0.0)
        label.set_hexpand(True)
        self.pack_start(label, True, True, 0)

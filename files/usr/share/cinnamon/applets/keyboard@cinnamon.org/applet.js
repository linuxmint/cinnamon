const Applet = imports.ui.applet;
const St = imports.gi.St;
const Clutter = imports.gi.Clutter;
const Pango = imports.gi.Pango;
const Main = imports.ui.main;
const PopupMenu = imports.ui.popupMenu;
const Util = imports.misc.util;
const Cinnamon = imports.gi.Cinnamon;
const Gio = imports.gi.Gio;
const Signals = imports.signals;
const KeyboardManager = imports.ui.keyboardManager;
const IBus = imports.gi.IBus;
const IBusManager = imports.misc.ibusManager;
const IMFramework = imports.misc.imFramework;
const SignalManager = imports.misc.signalManager;

const PANEL_EDIT_MODE_KEY = "panel-edit-mode";
const ALWAYS_SHOW_KEY = "keyboard-layout-always-show";

const POPUP_MENU_ICON_STYLE_CLASS = "popup-menu-icon";
const APPLET_ICON_STYLE_CLASS = "applet-icon";

class LayoutMenuItem extends PopupMenu.PopupBaseMenuItem {
    constructor(layout_setter, indicator, long_name) {
        super();

        this._layout_setter = layout_setter;
        this.label = new St.Label({ text: long_name });
        this.indicator = indicator;
        this.addActor(this.label);
        this.addActor(this.indicator);
    }

    activate(event) {
        PopupMenu.PopupBaseMenuItem.prototype.activate.call(this);
        this._layout_setter();
    }
}

class CinnamonKeyboardApplet extends Applet.Applet {
    constructor(metadata, orientation, panel_height, instance_id) {
        super(orientation, panel_height, instance_id);

        this._panel_icon_box = new St.Widget({ layout_manager: new Clutter.BinLayout() });

        this._signalManager = new SignalManager.SignalManager(null);
        this._indicators = new Map();

        this._signalManager.connect(this.panel, "icon-size-changed", () => this._rebuildIndicators());

        this.actor.add(this._panel_icon_box, {
            y_align: St.Align.MIDDLE,
            y_fill: false
        });

        this.setAllowedLayout(Applet.AllowedLayout.BOTH);

        this._selectedLayout = null;
        this._layoutItems = new Map();

        // Under fcitx, layout/IME state and indication belong to fcitx's own tray
        // icon. Stay hidden and don't suppress the external IM's tray icon.
        this._imIsFcitx = IMFramework.getFramework() === IMFramework.FRAMEWORK_FCITX;

        try {
            this.metadata = metadata;
            if (!this._imIsFcitx) {
                Main.systrayManager.registerTrayIconReplacement("keyboard", metadata.uuid);
                Main.systrayManager.registerTrayIconReplacement("input-method", metadata.uuid);
            }

            this.menuManager = new PopupMenu.PopupMenuManager(this);
            this.menu = new Applet.AppletPopupMenu(this, orientation);
            this.menuManager.addMenu(this.menu);

            this.actor.add_style_class_name('panel-status-button');

            const _syncConfig = () => this._syncConfig();

            this._signalManager.connect(global.settings, 'changed::' + PANEL_EDIT_MODE_KEY, () => this._onPanelEditModeChanged());

            this._layoutSection = new PopupMenu.PopupMenuSection();
            this.menu.addMenuItem(this._layoutSection);
            this._propSeparator = new PopupMenu.PopupSeparatorMenuItem();
            this.menu.addMenuItem(this._propSeparator);
            this._propSection = new PopupMenu.PopupMenuSection();
            this.menu.addMenuItem(this._propSection);
            this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
            this.showLayoutAction = this.menu.addAction(_("Show Keyboard Layout"), () => this._showActiveLayout());
            Cinnamon.find_program_in_path('gucharmap', (path) => {
                if (path == null || this.menu == null) {
                    return;
                }

                this.menu.addAction(_("Show Character Table"), () => {
                    Main.overview.hide();
                    Util.spawn(['gucharmap']);
                });
            });
            this._applet_context_menu.addSettingsAction(_("Manage keyboard layouts"), 'keyboard', "layouts");

            this._signalManager.connect(global.settings, 'changed::' + ALWAYS_SHOW_KEY, () => this._onPanelEditModeChanged());
            this._inputSourcesManager = KeyboardManager.getInputSourceManager();
            this._signalManager.connect(this._inputSourcesManager, "sources-changed", this._onSourcesChanged.bind(this));
            this._signalManager.connect(this._inputSourcesManager, "current-source-changed", this._onCurrentSourceChanged.bind(this));
            this._syncConfig();
            this._syncGroup();
        }
        catch (e) {
            global.logError(e);
        }
    }

    _showActiveLayout() {
        Main.overview.hide();

        let source = this._inputSourcesManager.currentSource;

        let args = ['cinnamon-keyboard-display', '-l', source.xkbLayout];
        if (source.variant.length > 0)
            args.push('-v', source.variant);

        Util.spawn(args);
    }

    _onCurrentSourceChanged() {
        this._syncGroup();
    }

    _onSourcesChanged() {
        this._syncConfig();
    }

    _shouldShowIndicator() {
        if (this._imIsFcitx || this._inputSourcesManager.numInputSources == 0)
            return false;

        return this._inputSourcesManager.multipleSources ||
            global.settings.get_boolean(ALWAYS_SHOW_KEY);
    }

    _onPanelEditModeChanged() {
        this.actor.visible = !this._imIsFcitx &&
            (global.settings.get_boolean(PANEL_EDIT_MODE_KEY) || this._shouldShowIndicator());
    }

    on_applet_added_to_panel() {
        if (global.settings.get_boolean(PANEL_EDIT_MODE_KEY)) {
            this._onPanelEditModeChanged();
        }

        this._signalManager.connect(this, 'orientation-changed', () => this.on_orientation_changed());
    }

    on_orientation_changed() {
        this._rebuildIndicators();
    }

    _onButtonPressEvent(actor, event) {
        // Cycle to the next layout
        if (event.get_button() === 2) {
            let new_index = this._inputSourcesManager.currentSource.index + 1;
            if (new_index == this._inputSourcesManager.numInputSources) {
                new_index = 0;
            }

            this._inputSourcesManager.activateInputSourceIndex(new_index);
        }

        return Applet.Applet.prototype._onButtonPressEvent.call(this, actor, event);
    }

    on_applet_clicked(event) {
        this.menu.toggle();
    }

    _syncConfig() {
        this._layoutItems.forEach((v, k, m) => v.destroy());
        this._layoutItems = new Map()

        this._selectedLayout = null;

        for (const sourceId of Object.keys(this._inputSourcesManager.inputSources)) {
            const source = this._inputSourcesManager.inputSources[sourceId];

            let actor = null;

            if (source.type === 'ibus' || this._inputSourcesManager.showFlags) {
                actor = this._inputSourcesManager.createFlagIcon(source, POPUP_MENU_ICON_STYLE_CLASS, 22);
            }

            if (actor == null) {
                actor = new St.Label({ text: source.shortName, style_class: "applet-label" });
            }

            const menuItem = new LayoutMenuItem(
                () => source.activate(true),
                actor, source.displayName
            );

            this._layoutItems.set(source, menuItem);
            this._layoutSection.addMenuItem(menuItem);
        }

        if (!this._shouldShowIndicator()) {
            this.menu.close();
            this.actor.hide();
        } else {
            this.actor.show();
        }

        this._rebuildIndicators();
    }

    _createIndicator(source) {
        const iconSize = this.getPanelIconSize(St.IconType.FULLCOLOR);
        const indicator = this._inputSourcesManager.createIndicator(
            source, APPLET_ICON_STYLE_CLASS, "applet-label", iconSize);

        if (indicator instanceof St.Label)
            indicator.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;

        this._panel_icon_box.add_child(indicator);
        this._indicators.set(source, indicator);
    }

    // Every layout's indicator stays in the box and only the current one is
    // shown, so that switching neither resizes the applet nor reloads a flag.
    _rebuildIndicators() {
        this._panel_icon_box.destroy_all_children();
        this._indicators.clear();

        for (const source of Object.values(this._inputSourcesManager.inputSources))
            this._createIndicator(source);

        this._showCurrentIndicator();
    }

    _showCurrentIndicator() {
        const selected = this._inputSourcesManager.currentSource;

        for (const [source, indicator] of this._indicators)
            indicator.opacity = source === selected ? 255 : 0;
    }

    _syncGroup() {
        const selected = this._inputSourcesManager.currentSource;

        if (this._selectedLayout) {
            this._selectedLayout.setShowDot(false);
            this._selectedLayout = null;
        }

        const item = this._layoutItems.get(selected);
        item.setShowDot(true);

        this._selectedLayout = item;
        this.set_applet_tooltip(selected.displayName);

        // An ibus engine's indicator follows its properties.
        if (selected.type === 'ibus') {
            this._indicators.get(selected)?.destroy();
            this._createIndicator(selected);
        }

        this._showCurrentIndicator();

        if (!this._shouldShowIndicator()) {
            this.actor.hide();
        }

        this.showLayoutAction.setSensitive(selected.type === 'xkb');

        this._updatePropertySection(selected.properties);
    }

    _updatePropertySection(properties) {
        // this._propSeparator.hide();
        this._propSection.actor.hide();
        this._propSection.removeAll();

        this._buildPropSubMenu(this._propSection, properties);
    }

    _buildPropSubMenu(menu, props) {
        if (!props)
            return;

        this._propSection.actor.show();
        let ibusManager = IBusManager.getIBusManager();
        let radioGroup = [];
        let p;
        for (let i = 0; (p = props.get(i)) != null; ++i) {
            let prop = p;

            if (!prop.get_visible())
                continue;

            let item;
            let type = prop.get_prop_type();
            switch (type) {
            case IBus.PropType.MENU:
                item = new PopupMenu.PopupSubMenuMenuItem(prop.get_label().get_text());
                this._buildPropSubMenu(item.menu, prop.get_sub_props());
                break;

            case IBus.PropType.RADIO:
                item = new PopupMenu.PopupMenuItem(prop.get_label().get_text());
                item.prop = prop;
                radioGroup.push(item);
                item.radioGroup = radioGroup;

                item.setOrnament(PopupMenu.OrnamentType.DOT, prop.get_state() == IBus.PropState.CHECKED);
                item.connect('activate', () => {
                    if (item.prop.get_state() == IBus.PropState.CHECKED)
                        return;

                    let group = item.radioGroup;
                    for (let j = 0; j < group.length; ++j) {
                        let checked = group[j] == item;
                        group[j].setOrnament(PopupMenu.OrnamentType.DOT, checked);
                        group[j].prop.set_state(checked ? IBus.PropState.CHECKED
                                                        : IBus.PropState.UNCHECKED);
                    }
                    ibusManager.activateProperty(item.prop.get_key(),
                                                 IBus.PropState.CHECKED);
                });
                break;

            case IBus.PropType.TOGGLE:
                item = new PopupMenu.PopupSwitchMenuItem(prop.get_label().get_text(), prop.get_state() == IBus.PropState.CHECKED);
                item.prop = prop;
                item.connect('toggled', () => {
                    if (item.state) {
                        item.prop.set_state(IBus.PropState.CHECKED);
                        ibusManager.activateProperty(item.prop.get_key(),
                                                     IBus.PropState.CHECKED);
                    } else {
                        item.prop.set_state(IBus.PropState.UNCHECKED);
                        ibusManager.activateProperty(item.prop.get_key(),
                                                     IBus.PropState.UNCHECKED);
                    }
                });
                break;

            case IBus.PropType.NORMAL:
                item = new PopupMenu.PopupMenuItem(prop.get_label().get_text());
                item.prop = prop;
                item.connect('activate', () => {
                    ibusManager.activateProperty(item.prop.get_key(),
                                                 item.prop.get_state());
                });
                break;

            case IBus.PropType.SEPARATOR:
                item = new PopupMenu.PopupSeparatorMenuItem();
                break;

            default:
                log('IBus property %s has invalid type %d'.format(prop.get_key(), type));
                continue;
            }

            item.setSensitive(prop.get_sensitive());
            menu.addMenuItem(item);
        }
    }

    on_applet_removed_from_panel() {
        this._signalManager.disconnectAllSignals();
        Main.systrayManager.unregisterTrayIconReplacement(this.metadata.uuid);
    }
};

function main(metadata, orientation, panel_height, instance_id) {
    return new CinnamonKeyboardApplet(metadata, orientation, panel_height, instance_id);
}

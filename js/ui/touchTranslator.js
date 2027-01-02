// -*- mode: js; js-indent-level: 4; indent-tabs-mode: nil -*-

const Cinnamon = imports.gi.Cinnamon;
const Clutter = imports.gi.Clutter;
const GLib = imports.gi.GLib;
const Meta = imports.gi.Meta;
const St = imports.gi.St;

const DND = imports.ui.dnd;
const Main = imports.ui.main;

/**
 * TouchTranslator:
 *
 * The panel, applets, menus and dialogs only listen for pointer events. The X
 * server emulates those for touchscreens, but nothing does in a Wayland session.
 * This makes the first finger that touches Cinnamon's own UI act as a pointer
 * with the primary button held down. Windows get their touch events natively.
 */
var TouchTranslator = class {
    constructor() {
        const seat = Clutter.get_default_backend().get_default_seat();

        this._pointer = seat.create_virtual_device(Clutter.InputDeviceType.POINTER_DEVICE);
        this._touchId = 0; // the touch point currently acting as the pointer
        this._discardClick = false; // the touch was cancelled, its release is still to come

        global.stage.connect('captured-event', (actor, event) => this._onCapturedEvent(event));
    }

    _onCapturedEvent(event) {
        switch (event.type()) {
        case Clutter.EventType.TOUCH_BEGIN:
            return this._onTouchBegin(event);
        case Clutter.EventType.TOUCH_UPDATE:
            if (!this._isTracked(event))
                return Clutter.EVENT_PROPAGATE;

            this._move(event);
            return Clutter.EVENT_STOP;
        case Clutter.EventType.TOUCH_END:
            if (!this._isTracked(event))
                return Clutter.EVENT_PROPAGATE;

            this._release();
            return Clutter.EVENT_STOP;
        case Clutter.EventType.TOUCH_CANCEL:
            if (!this._isTracked(event))
                return Clutter.EVENT_PROPAGATE;

            this._cancel(event.get_device());
            return Clutter.EVENT_STOP;
        case Clutter.EventType.BUTTON_PRESS:
            // Cancelled before the translated press got here.
            return this._discardClick ? Clutter.EVENT_STOP : Clutter.EVENT_PROPAGATE;
        case Clutter.EventType.BUTTON_RELEASE:
            if (!this._discardClick)
                return Clutter.EVENT_PROPAGATE;

            this._discardClick = false;
            return Clutter.EVENT_STOP;
        case Clutter.EventType.ENTER:
        case Clutter.EventType.LEAVE:
            // Touch points have their own crossing events. An actor gets a
            // leave event as soon as the finger is lifted, which is before the
            // translated button release. To the actor that looks like the
            // pointer left with the button still down, so some ignore the
            // release. The translated pointer has crossing events as well, and
            // those are in the right order.
            return Cinnamon.get_event_touch_id(event) ? Clutter.EVENT_STOP : Clutter.EVENT_PROPAGATE;
        default:
            return Clutter.EVENT_PROPAGATE;
        }
    }

    _onTouchBegin(event) {
        // The end of the previous touch never arrived. Don't leave the button
        // stuck.
        if (this._isTracked(event))
            this._release();

        // Only one finger at a time can be the pointer.
        if (this._touchId || !this._isForCinnamon(event))
            return Clutter.EVENT_PROPAGATE;

        this._touchId = Cinnamon.get_event_touch_id(event);
        this._move(event);
        this._setButton(Clutter.ButtonState.PRESSED);
        return Clutter.EVENT_STOP;
    }

    _isTracked(event) {
        return this._touchId !== 0 && Cinnamon.get_event_touch_id(event) === this._touchId;
    }

    _isForCinnamon(event) {
        // All input is Cinnamon's while a menu or dialog is open. Touching a
        // window has to close the menu.
        if (Main.modalCount > 0)
            return true;

        for (let actor = event.get_source(); actor; actor = actor.get_parent()) {
            if (actor instanceof Meta.WindowActor)
                return false;
        }

        return true;
    }

    _move(event) {
        const [x, y] = event.get_coords();
        this._pointer.notify_absolute_motion(GLib.get_monotonic_time(), x, y);
    }

    _setButton(state) {
        this._pointer.notify_button(GLib.get_monotonic_time(), Clutter.BUTTON_PRIMARY, state);
    }

    _release() {
        this._touchId = 0;
        this._setButton(Clutter.ButtonState.RELEASED);
    }

    // The touch turned out to be unintentional, for example a palm. The button
    // has to be released, but that must not count as a click.
    _cancel(device) {
        DND.cancelPress();

        const grabActor = device.get_grabbed_actor();
        if (grabActor instanceof St.Button)
            grabActor.fake_release();

        // What still has a grab, such as a slider, needs the release to end it
        // and gets it directly. Otherwise stop it on its way.
        this._discardClick = !device.get_grabbed_actor();
        this._release();
    }
};

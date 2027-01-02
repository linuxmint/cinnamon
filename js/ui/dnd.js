// -*- mode: js; js-indent-level: 4; indent-tabs-mode: nil -*-

const Clutter = imports.gi.Clutter;
const GLib = imports.gi.GLib;
const GObject = imports.gi.GObject;
const Gtk = imports.gi.Gtk;
const St = imports.gi.St;
const Cinnamon = imports.gi.Cinnamon;
const Signals = imports.signals;
const Tweener = imports.ui.tweener;
const Main = imports.ui.main;

const Params = imports.misc.params;

var DND_ANIMATION_TIME = 200;
// Time to scale down to maxDragActorSize
var SCALE_ANIMATION_TIME = 250;
// Time to animate to original position on cancel
var SNAP_BACK_ANIMATION_TIME = 250;
// Time to animate to original position on success
var REVERT_ANIMATION_TIME = 750;

var DragMotionResult = {
    NO_DROP:       0,
    COPY_DROP:     1,
    MOVE_DROP:     2,
    POINTING_DROP: 3,
    CONTINUE:      4
};

var DRAG_CURSOR_MAP = {
    0: Cinnamon.Cursor.NO_DROP,
    1: Cinnamon.Cursor.COPY,
    2: Cinnamon.Cursor.MOVE,
    3: Cinnamon.Cursor.POINTER
};

var DragDropResult = {
    FAILURE:  0,
    SUCCESS:  1,
    CONTINUE: 2
};

var eventHandlerActor = null;
var currentDraggable = null;
let pressedDraggable = null; // has the pointer grab, but the drag may never start
var dragMonitors = [];
var targetMonitors = [];

function _getEventHandlerActor() {
    if (!eventHandlerActor) {
        eventHandlerActor = new Clutter.Actor({ width: 0, height: 0 });
        Main.uiGroup.add_actor(eventHandlerActor);
        // We connect to 'event' rather than 'captured-event' because the capturing phase doesn't happen
        // when you've grabbed the pointer.
        eventHandlerActor.connect('event',
                                  function(actor, event) {
                                      return currentDraggable._onEvent(actor, event);
                                  });
    }
    return eventHandlerActor;
}

function addDragMonitor(monitor) {
    dragMonitors.push(monitor);
}

function removeDragMonitor(monitor) {
    for (let i = 0; i < dragMonitors.length; i++)
        if (dragMonitors[i] == monitor) {
            dragMonitors.splice(i, 1);
            return;
        }
}

function isDragging() {
    return currentDraggable != null;
}

/**
 * cancelPress:
 *
 * Gives up the current button press on a draggable, if there is one. A drag in
 * progress snaps back. If it hasn't started yet, it won't.
 */
function cancelPress() {
    if (currentDraggable) {
        if (currentDraggable._dragInProgress)
            currentDraggable._cancelDrag(null);
    } else if (pressedDraggable) {
        pressedDraggable.fakeRelease();
    }
}

var _Draggable = class Draggable {
    constructor(actor, params, target) {
        params = Params.parse(params, { manualMode: false,
                                        restoreOnSuccess: false,
                                        overrideX: undefined,
                                        overrideY: undefined,
                                        dragActorMaxSize: undefined,
                                        dragActorOpacity: undefined });

        this.inhibit = false; // Use the inhibit flag to temporarily disable an object from being draggable

        this.actor = actor;
        this.target = null;
        this.recentDropTarget = null;

        this.drag_device = null

        if (target) {
            this.target = target;
        }

        if (!params.manualMode)
            this.actor.connect('button-press-event', this._onButtonPress.bind(this));

        this.actor.connect('destroy', () => {
            this._actorDestroyed = true;
            if (this._dragActor === this.actor)
                this._dragActorDestroyed = true;

            if (this._dragInProgress && this._dragCancellable)
                this._cancelDrag(null);
            this.disconnectAll();
        });
        this._onEventId = null;

        this._restoreOnSuccess = params.restoreOnSuccess;
        this._dragActorMaxSize = params.dragActorMaxSize;
        this._dragActorOpacity = params.dragActorOpacity;
        this._overrideX = params.overrideX;
        this._overrideY = params.overrideY;

        this._buttonDown = false; // The mouse button has been pressed and has not yet been released.
        this._dragInProgress = false; // The drag has been started, and has not been dropped or cancelled yet.
        this._animationInProgress = false; // The drag is over and the item is in the process of animating to its original position (snapping back or reverting).
        this._dragCancellable = true;

        this._eventsGrabbed = false;
    }

    _onButtonPress(actor, event) {
        if (this.inhibit)
            return false;

        if (event.get_button() != 1)
            return false;

        if (Tweener.getTweenCount(actor))
            return false;

        if (['opacity', 'scale-x', 'scale-y', 'x', 'y', 'width', 'height'].some(p => actor.get_transition(p)))
            return false;

        // Clean up any existing grab before starting a new one (fixes #13462)
        // This prevents pointer grabs from accumulating during rapid clicks
        if (this._onEventId) {
            this._ungrabActor(event);
        }

        this._buttonDown = true;
        this._grabActor(event);

        let [stageX, stageY] = event.get_coords();
        this._dragStartX = stageX;
        this._dragStartY = stageY;

        return false;
    }

    _grabActor(event) {
        this.drag_device = event.get_device();
        this.drag_device.grab(this.actor);
        this._onEventId = this.actor.connect('event',
                                             this._onEvent.bind(this));
        pressedDraggable = this;
    }

    _ungrabActor(event) {
        if (!this._onEventId)
            return;

        if (this.drag_device) {
            this.drag_device.ungrab();
        } else if (event) {
            event.get_device().ungrab();
        }

        this.actor.disconnect(this._onEventId);
        this._onEventId = null;
        if (pressedDraggable === this)
            pressedDraggable = null;
    }

    _grabEvents(event) {
        if (!this._eventsGrabbed) {
            this._eventsGrabbed = Main.pushModal(_getEventHandlerActor(), undefined, undefined, Cinnamon.ActionMode.NORMAL);
            if (this._eventsGrabbed) {
                this.drag_device = event.get_device()
                this.drag_device.grab(_getEventHandlerActor());
            }
        }
    }

    _ungrabEvents() {
        if (this._eventsGrabbed) {
            this.drag_device.ungrab();
            Main.popModal(_getEventHandlerActor());
            this._eventsGrabbed = false;
        }
    }

    _onEvent(actor, event) {
        // We intercept BUTTON_RELEASE event to know that the button was released in case we
        // didn't start the drag, to drop the draggable in case the drag was in progress, and
        // to complete the drag and ensure that whatever happens to be under the pointer does
        // not get triggered if the drag was cancelled with Esc.
        if (event.type() == Clutter.EventType.BUTTON_RELEASE) {
            this._buttonDown = false;
            if (this._dragInProgress) {
                return this._dragActorDropped(event);
            } else if (this._dragActor != null && !this._animationInProgress) {
                // Drag must have been cancelled with Esc.
                // Check if escaped drag was from a desklet
                if (this.target?._delegate.cancelDrag){
                    this.target._delegate.cancelDrag(this.actor._delegate, this._dragActor);
                }
                this._dragComplete();
                return true;
            } else {
                // Drag has never started.
                this._ungrabActor(event);
                return false;
            }
        // We intercept MOTION event to figure out if the drag has started and to draw
        // this._dragActor under the pointer when dragging is in progress
        } else if (event.type() == Clutter.EventType.MOTION) {
            if (this._dragInProgress) {
                return this._updateDragPosition(event);
            } else if (this._dragActor == null) {
                return this._maybeStartDrag(event);
            }
        // We intercept KEY_PRESS event so that we can process Esc key press to cancel
        // dragging and ignore all other key presses.
        } else if (event.type() == Clutter.EventType.KEY_PRESS && this._dragInProgress) {
            let symbol = event.get_key_symbol();
            if (symbol === Clutter.KEY_Escape) {
                this._cancelDrag(event);
                return true;
            }
        }

        return false;
    }

    /**
     * fakeRelease:
     *
     * Fake a release event.
     * Must be called if you want to intercept release events on draggable
     * actors for other purposes (for example if you're using
     * PopupMenu.ignoreRelease())
     */
    fakeRelease() {
        this._buttonDown = false;
        this._ungrabActor();
    }

    /**
     * startDrag:
     * @stageX: X coordinate of event
     * @stageY: Y coordinate of event
     * @time: Event timestamp
     *
     * Directly initiate a drag and drop operation from the given actor.
     * This function is useful to call if you've specified manualMode
     * for the draggable.
     */
    startDrag(stageX, stageY, event) {
        currentDraggable = this;
        this._dragInProgress = true;
        this._dragCancellable = true;
        this._dragActorDestroyed = false;

        // Special-case St.Button: the pointer grab messes with the internal
        // state, so force a reset to a reasonable state here
        if (this.actor instanceof St.Button) {
            this.actor.fake_release();
            this.actor.hover = false;
        }

        this.emit('drag-begin', event.get_time());
        if (this._onEventId)
            this._ungrabActor(event);
        this._grabEvents(event);
        global.set_cursor(Cinnamon.Cursor.NO_DROP);

        this._dragX = this._dragStartX = stageX;
        this._dragY = this._dragStartY = stageY;

        if (this.actor._delegate && this.actor._delegate.getDragActor) {
            this._dragActor = this.actor._delegate.getDragActor();
            this._dragActor.connectObject('destroy', () => {
                this._dragActorDestroyed = true;
                if (this._dragInProgress && this._dragCancellable)
                    this._cancelDrag(null);
            }, this);
            global.reparentActor(this._dragActor, Main.uiGroup);
            this._dragActor.raise_top();
            Cinnamon.util_set_hidden_from_pick(this._dragActor, true);

            // Drag actor does not always have to be the same as actor. For example drag actor
            // can be an image that's part of the actor. So to perform "snap back" correctly we need
            // to know what was the drag actor source.
            if (this.actor._delegate.getDragActorSource) {
                this._dragActorSource = this.actor._delegate.getDragActorSource();
                // If the user dragged from the source, then position
                // the dragActor over it. Otherwise, center it
                // around the pointer
                let [sourceX, sourceY] = this._dragActorSource.get_transformed_position();
                let x, y;
                if (stageX > sourceX && stageX <= sourceX + this._dragActor.width &&
                    stageY > sourceY && stageY <= sourceY + this._dragActor.height) {
                    x = sourceX;
                    y = sourceY;
                } else {
                    x = stageX - this._dragActor.width / 2;
                    y = stageY - this._dragActor.height / 2;
                }
                this._dragActor.set_position(x, y);
            } else {
                this._dragActorSource = this.actor;
            }
            this._dragOrigParent = undefined;

            this._dragOffsetX = this._dragActor.x - this._dragStartX;
            this._dragOffsetY = this._dragActor.y - this._dragStartY;
        } else {
            this._dragActor = this.actor;

            this._dragActorSource = undefined;
            this._dragOrigParent = this.actor.get_parent();
            this._dragOrigX = this._dragActor.x;
            this._dragOrigY = this._dragActor.y;
            this._dragOrigScale = this._dragActor.scale_x;

            // Set the actor's scale such that it will keep the same
            // transformed size when it's reparented to the uiGroup
            let [scaledWidth, scaledHeight] = this.actor.get_transformed_size();
            this._dragActor.set_scale(scaledWidth / this.actor.width,
                                      scaledHeight / this.actor.height);

            let [actorStageX, actorStageY] = this.actor.get_transformed_position();
            this._dragOffsetX = actorStageX - this._dragStartX;
            this._dragOffsetY = actorStageY - this._dragStartY;

            global.reparentActor(this._dragActor, Main.uiGroup);
            this._dragActor.raise_top();
            Cinnamon.util_set_hidden_from_pick(this._dragActor, true);

            this._dragOrigParent.connectObject('destroy', () => {
                this._dragOrigParent = null;
            }, this);
        }

        this._dragOrigOpacity = this._dragActor.opacity;
        if (this._dragActorOpacity != undefined)
            this._dragActor.opacity = this._dragActorOpacity;

        this._snapBackX = this._dragStartX + this._dragOffsetX;
        this._snapBackY = this._dragStartY + this._dragOffsetY;
        this._snapBackScale = this._dragActor.scale_x;

        if (this._dragActorMaxSize != undefined) {
            let [scaledWidth, scaledHeight] = this._dragActor.get_transformed_size();
            let currentSize = Math.max(scaledWidth, scaledHeight);
            if (currentSize > this._dragActorMaxSize) {
                let scale = this._dragActorMaxSize / currentSize;
                let origScale =  this._dragActor.scale_x;
                let origDragOffsetX = this._dragOffsetX;
                let origDragOffsetY = this._dragOffsetY;

                // The position of the actor changes as we scale
                // around the drag position, but we can't just tween
                // to the final position because that tween would
                // fight with updates as the user continues dragging
                // the mouse; instead we do the position computations in
                // an onUpdate() function.
                this._dragActor.ease({
                    scale_x: scale * origScale,
                    scale_y: scale * origScale,
                    animationRequired: true,
                    duration: SCALE_ANIMATION_TIME,
                    mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                    onUpdate: () => {
                        let currentScale = this._dragActor.scale_x / origScale;
                        this._dragOffsetX = currentScale * origDragOffsetX;
                        this._dragOffsetY = currentScale * origDragOffsetY;
                        this._setDragActorPosition();
                    }
                });
            }
        }
    }

    _maybeStartDrag(event) {
        let [stageX, stageY] = event.get_coords();

        // See if the user has moved the mouse enough to trigger a drag
        let threshold = Gtk.Settings.get_default().gtk_dnd_drag_threshold;
        if ((Math.abs(stageX - this._dragStartX) > threshold ||
             Math.abs(stageY - this._dragStartY) > threshold)) {
                this.startDrag(stageX, stageY, event);
                this._updateDragPosition(event);
        }

        return true;
    }

    _updateDragHover() {
        this._updateHoverId = 0;
        let target = null;
        let result = null;

        let x = this._overrideX == undefined ? this._dragX : this._overrideX;
        let y = this._overrideY == undefined ? this._dragY : this._overrideY;

        if (this.recentDropTarget) {
            let allocation = Cinnamon.util_get_transformed_allocation(this.recentDropTarget);

            if (x < allocation.x1 || x > allocation.x2 || y < allocation.y1 || y > allocation.y2) {
                this.recentDropTarget._delegate.handleDragOut();
                this.recentDropTarget = null;
            }
        }

        if (this.target) {
            target = this.target;
        } else {
            let stage = this._dragActor.get_stage();
            if (!stage) {
                return;
            }
            target = stage.get_actor_at_pos(Clutter.PickMode.ALL, x, y);
        }

        let dragEvent = {
            x: this._dragX,
            y: this._dragY,
            dragActor: this._dragActor,
            source: this.actor._delegate,
            targetActor: target
        };
        for (let i = 0; i < dragMonitors.length; i++) {
            let motionFunc = dragMonitors[i].dragMotion;
            if (motionFunc) {
                result = motionFunc(dragEvent);
                if (result == DragMotionResult.MOVE_DROP || result == DragMotionResult.COPY_DROP) {
                    break;
                }
            }
        }

        while (target) {
            if (target._delegate && target._delegate.handleDragOver) {
                let [r, targX, targY] = target.transform_stage_point(x, y);
                // We currently loop through all parents on drag-over even if one of the children has handled it.
                // We can check the return value of the function and break the loop if it's true if we don't want
                // to continue checking the parents.
                result = target._delegate.handleDragOver(this.actor._delegate,
                                                             this._dragActor,
                                                             targX,
                                                             targY,
                                                             0);
                if (result == DragMotionResult.MOVE_DROP || result == DragMotionResult.COPY_DROP) {
                    if (target._delegate.handleDragOut) this.recentDropTarget = target;
                    break;
                }
            }
            target = target.get_parent();
        }
        if (result in DRAG_CURSOR_MAP) global.set_cursor(DRAG_CURSOR_MAP[result]);
        else global.set_cursor(Cinnamon.Cursor.NO_DROP);
        return false;
    }

    _queueUpdateDragHover() {
        if (this._updateHoverId)
            return;

        this._updateHoverId = GLib.idle_add(GLib.PRIORITY_DEFAULT,
                                            this._updateDragHover.bind(this));
    }

    _updateDragPosition(event) {
        let [stageX, stageY] = event.get_coords();
        this._dragX = stageX;
        this._dragY = stageY;

        this._setDragActorPosition();

        this._queueUpdateDragHover();
        return true;
    }

    _setDragActorPosition() {
        this._dragActor.x = this._overrideX == undefined ?
            this._dragX + this._dragOffsetX : this._overrideX;

        this._dragActor.y = this._overrideY == undefined ?
            this._dragY + this._dragOffsetY : this._overrideY;
    }

    _dragActorDropped(event) {
        let [dropX, dropY] = event.get_coords();
        let target = null;

        if (this._overrideX != undefined) dropX = this._overrideX;
        if (this._overrideY != undefined) dropY = this._overrideY;

        if (this.target)
            target = this.target;
        else
            target = this._dragActor.get_stage().get_actor_at_pos(Clutter.PickMode.ALL,
                                                                  dropX, dropY);

        // We call observers only once per motion with the innermost
        // target actor. If necessary, the observer can walk the
        // parent itself.
        let dropEvent = {
            dropActor: this._dragActor,
            targetActor: target,
            clutterEvent: event
        };
        for (let i = 0; i < dragMonitors.length; i++) {
            let dropFunc = dragMonitors[i].dragDrop;
            if (dropFunc)
                switch (dropFunc(dropEvent)) {
                    case DragDropResult.FAILURE:
                    case DragDropResult.SUCCESS:
                        return true;
                    case DragDropResult.CONTINUE:
                        continue;
                }
        }

        // At this point it is too late to cancel a drag by destroying
        // the actor, the fate of which is decided by acceptDrop and its
        // side-effects
        this._dragCancellable = false;

        while (target) {
            if (target._delegate && target._delegate.acceptDrop) {
                let [r, targX, targY] = target.transform_stage_point(dropX, dropY);
                if (target._delegate.acceptDrop(this.actor._delegate,
                                                this._dragActor,
                                                targX,
                                                targY,
                                                event.get_time())) {
                    // If it accepted the drop without taking the actor,
                    // handle it ourselves.
                    if (!this._dragActorDestroyed && this._dragActor.get_parent() === Main.uiGroup) {
                        if (this._restoreOnSuccess) {
                            this._restoreDragActor(event.get_time());
                            return true;
                        } else
                            this._dragActor.destroy();
                    }

                    this._dragInProgress = false;
                    global.unset_cursor();
                    this.emit('drag-end', event.get_time(), true);
                    this._dragComplete(event);
                    return true;
                }
            }
            target = target.get_parent();
        }

        this._cancelDrag(event);

        return true;
    }

    _getRestoreLocation() {
        let x, y, scale;

        if (this._dragActorSource && this._dragActorSource.visible) {
            // Snap the clone back to its source
            [x, y] = this._dragActorSource.get_transformed_position();
            let [sourceScaledWidth, sourceScaledHeight] = this._dragActorSource.get_transformed_size();
            scale = this._dragActor.width / sourceScaledWidth;
        } else if (this._dragOrigParent) {
            // Snap the actor back to its original position within
            // its parent, adjusting for the fact that the parent
            // may have been moved or scaled
            let [parentX, parentY] = this._dragOrigParent.get_transformed_position();
            let [parentWidth, parentHeight] = this._dragOrigParent.get_size();
            let [parentScaledWidth, parentScaledHeight] = this._dragOrigParent.get_transformed_size();
            let parentScale = 1.0;
            if (parentWidth != 0)
                parentScale = parentScaledWidth / parentWidth;

            x = parentX + parentScale * this._dragOrigX;
            y = parentY + parentScale * this._dragOrigY;
            scale = this._dragOrigScale * parentScale;
        } else {
            // Snap back actor to its original stage position
            x = this._snapBackX;
            y = this._snapBackY;
            scale = this._snapBackScale;
        }

        return [x, y, scale];
    }

    _cancelDrag(event) {
        let eventTime;
        if (event !== null) {
            eventTime = event.get_time();
        } else {
            eventTime = global.get_current_time()
        }
        this.emit('drag-cancelled', eventTime);
        this._dragInProgress = false;

        if (this._actorDestroyed || this._dragActorDestroyed) {
            this._onAnimationComplete(this._dragActor, eventTime);
            return;
        }

        let [snapBackX, snapBackY, snapBackScale] = this._getRestoreLocation();
        this._animationInProgress = true;
        // No target, so snap back
        this._dragActor.ease({
            x: snapBackX,
            y: snapBackY,
            scale_x: snapBackScale,
            scale_y: snapBackScale,
            animationRequired: true,
            duration: SNAP_BACK_ANIMATION_TIME,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            onStopped: () => {
                this._onAnimationComplete(this._dragActor, eventTime);
            }
        });
    }

    _restoreDragActor(eventTime) {
        this._dragInProgress = false;
        let [restoreX, restoreY, restoreScale] = this._getRestoreLocation();

        // fade the actor back in at its original location
        this._dragActor.set_position(restoreX, restoreY);
        this._dragActor.set_scale(restoreScale, restoreScale);
        this._dragActor.opacity = 0;

        this._animationInProgress = true;
        this._dragActor.ease({
            opacity: this._dragOrigOpacity,
            duration: REVERT_ANIMATION_TIME,
            animationRequired: true,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            onStopped: () => {
                this._onAnimationComplete(this._dragActor, eventTime);
            }
        });
    }

    _onAnimationComplete(dragActor, eventTime) {
        if (!this._dragActorDestroyed) {
            if (this._dragOrigParent) {
                global.reparentActor (dragActor, this._dragOrigParent);
                dragActor.set_scale(this._dragOrigScale, this._dragOrigScale);
                dragActor.set_position(this._dragOrigX, this._dragOrigY);
            } else {
                dragActor.destroy();
            }
        }
        global.unset_cursor();
        this.emit('drag-end', eventTime, false);

        this._animationInProgress = false;
        if (!this._buttonDown)
            this._dragComplete();
    }

    _dragComplete() {
        if (this._dragOrigParent && !this._dragActorDestroyed)
            Cinnamon.util_set_hidden_from_pick(this._dragActor, false);

        this._dragActor?.disconnectObject(this);
        this._dragOrigParent?.disconnectObject(this);

        this._ungrabEvents();
        global.sync_pointer();

        if (this._updateHoverId) {
            GLib.source_remove(this._updateHoverId);
            this._updateHoverId = 0;
        }

        this._dragActor = undefined;
        currentDraggable = null;
    }
};

Signals.addSignalMethods(_Draggable.prototype);

/**
 * makeDraggable:
 * @actor: Source actor
 * @params: (optional) Additional parameters
 *
 * Create an object which controls drag and drop for the given actor.
 *
 * If %manualMode is %true in @params, do not automatically start
 * drag and drop on click
 *
 * If %dragActorMaxSize is present in @params, the drag actor will
 * be scaled down to be no larger than that size in pixels.
 *
 * If %dragActorOpacity is present in @params, the drag actor will
 * will be set to have that opacity during the drag.
 *
 * Note that when the drag actor is the source actor and the drop
 * succeeds, the actor scale and opacity aren't reset; if the drop
 * target wants to reuse the actor, it's up to the drop target to
 * reset these values.
 */
function makeDraggable(actor, params, target) {
    return new _Draggable(actor, params, target);
}

var GenericDragPlaceholderItem = GObject.registerClass(
class GenericDragPlaceholderItem extends St.Bin {
    _init() {
        super._init({ style_class: 'drag-placeholder' });
        this._delegate = this;
    }

    get actor() {
        return this;
    }

    get child() {
        return this;
    }

    animateIn(onCompleteFunc) {
        let targetWidth = this.width;
        let targetHeight = this.height;

        this.set_size(0, 0);
        this.set_opacity(0);
        this.ease({
            width: targetWidth,
            height: targetHeight,
            opacity: 255,
            duration: DND_ANIMATION_TIME,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            onComplete: () => {
                if (typeof onCompleteFunc === 'function')
                    onCompleteFunc();
            }
        });
    }

    animateOutAndDestroy(onCompleteFunc) {
        this.ease({
            width: 0,
            height: 0,
            opacity: 0,
            duration: DND_ANIMATION_TIME,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            onComplete: () => {
                if (typeof onCompleteFunc === 'function')
                    onCompleteFunc();
                this.destroy();
            }
        });
    }
});

var LauncherDraggable = class {
    constructor(launchersBox) {
        this.launchersBox = launchersBox;
    }

    getId() {
        /* Implemented by draggable launchers */
        global.logError("Could not complete drag-and-drop.  Launcher does not implement LauncherDraggable");
    }
};

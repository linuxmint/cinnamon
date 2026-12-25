/* -*- mode: C; c-file-style: "gnu"; indent-tabs-mode: nil; -*- */

#include "config.h"

#include "cinnamon-embedded-window-private.h"
#include "cinnamon-global.h"
#include "cinnamon-util.h"

#include <gdk/gdkx.h>
#include <meta/display.h>
#include <meta/window.h>
#include <meta/util.h>
#include "cinnamon-tray-icon.h"

enum {
   PROP_0,

   PROP_WINDOW
};

typedef struct _CinnamonGtkEmbedPrivate CinnamonGtkEmbedPrivate;

struct _CinnamonGtkEmbedPrivate
{
  CinnamonEmbeddedWindow *window;

  ClutterActor *window_actor;
  gulong window_actor_destroyed_handler;

  gulong window_created_handler;
  GPtrArray *layout_watchers;
  gulong sync_id;
  ClutterActor *sync_stage; /* weak */
};

G_DEFINE_TYPE_WITH_PRIVATE (CinnamonGtkEmbed, cinnamon_gtk_embed, CLUTTER_TYPE_CLONE);

static void cinnamon_gtk_embed_set_window (CinnamonGtkEmbed       *embed,
                                        CinnamonEmbeddedWindow *window);

static void
cinnamon_gtk_embed_on_window_destroy (GtkWidget     *object,
                                   CinnamonGtkEmbed *embed)
{
  cinnamon_gtk_embed_set_window (embed, NULL);
}

static void
cinnamon_gtk_embed_remove_window_actor (CinnamonGtkEmbed *embed)
{
  CinnamonGtkEmbedPrivate *priv = cinnamon_gtk_embed_get_instance_private (embed);

  if (priv->window_actor)
    {
      g_clear_signal_handler (&priv->window_actor_destroyed_handler,
                              priv->window_actor);

      g_object_unref (priv->window_actor);
      priv->window_actor = NULL;
    }

  clutter_clone_set_source (CLUTTER_CLONE (embed), NULL);
}

static void
maintain_transparency (ClutterActor *actor,
                       GParamSpec *pspec,
                       gpointer user_data)
{
    if (clutter_actor_get_opacity (actor) != 0) {
        g_signal_stop_emission_by_name (actor, "notify::opacity");
        g_object_set (actor, "opacity", 0, NULL);
    }
}

static void
cinnamon_gtk_embed_window_created_cb (MetaDisplay   *display,
                                   MetaWindow    *window,
                                   CinnamonGtkEmbed *embed)
{
  CinnamonGtkEmbedPrivate *priv = cinnamon_gtk_embed_get_instance_private (embed);
  Window xwindow = meta_window_get_xwindow (window);
  GdkWindow *gdk_window = gtk_widget_get_window (GTK_WIDGET (priv->window));

  if (gdk_window && xwindow == gdk_x11_window_get_xid (gdk_window))
    {
      ClutterActor *window_actor =
        CLUTTER_ACTOR (meta_window_get_compositor_private (window));
      GCallback remove_cb = G_CALLBACK (cinnamon_gtk_embed_remove_window_actor);
      cairo_region_t *empty_region;

      clutter_clone_set_source (CLUTTER_CLONE (embed), window_actor);

      /* We want to explicitly clear the clone source when the window
         actor is destroyed because otherwise we might end up keeping
         it alive after it has been disposed. Otherwise this can cause
         a crash if there is a paint after mutter notices that the top
         level window has been destroyed, which causes it to dispose
         the window, and before the tray manager notices that the
         window is gone which would otherwise reset the window and
         unref the clone */
      priv->window_actor = g_object_ref (window_actor);
      priv->window_actor_destroyed_handler =
        g_signal_connect_swapped (window_actor,
                                  "destroy",
                                  remove_cb,
                                  embed);

      /* Hide the original actor otherwise it will appear in the scene
         as a normal window */
      clutter_actor_set_opacity (window_actor, 0);
      g_signal_connect (window_actor, "notify::opacity", G_CALLBACK (maintain_transparency), NULL);

      /* Also make sure it (or any of its children) doesn't block
         events on wayland */
      cinnamon_util_set_hidden_from_pick (window_actor, TRUE);

      /* Set an empty input shape on the window so that it can't get
         any input. This probably isn't the ideal way to achieve this.
         It would probably be better to force the window to go behind
         Mutter's guard window, but this is quite difficult to do as
         Mutter doesn't manage the stacking for override redirect
         windows and the guard window is repeatedly lowered to the
         bottom of the stack. */
      empty_region = cairo_region_create ();
      gdk_window_input_shape_combine_region (gdk_window,
                                             empty_region,
                                             0, 0 /* offset x/y */);
      cairo_region_destroy (empty_region);

      gdk_window_lower (gdk_window);

      /* Now that we've found the window we don't need to listen for
         new windows anymore */
      g_clear_signal_handler (&priv->window_created_handler,
                              display);
    }
}

static void
cinnamon_gtk_embed_on_window_mapped (GtkWidget     *object,
                                  CinnamonGtkEmbed *embed)
{
  CinnamonGtkEmbedPrivate *priv = cinnamon_gtk_embed_get_instance_private (embed);
  MetaDisplay *display = cinnamon_global_get_display (cinnamon_global_get ());

  if (priv->window_created_handler == 0 && priv->window_actor == NULL)
    /* Listen for new windows so we can detect when Mutter has
       created a MutterWindow for this window */
    priv->window_created_handler =
      g_signal_connect (display,
                        "window-created",
                        G_CALLBACK (cinnamon_gtk_embed_window_created_cb),
                        embed);
}

static void
cinnamon_gtk_embed_set_window (CinnamonGtkEmbed       *embed,
                            CinnamonEmbeddedWindow *window)
{
  CinnamonGtkEmbedPrivate *priv = cinnamon_gtk_embed_get_instance_private (embed);
  MetaDisplay *display = cinnamon_global_get_display (cinnamon_global_get ());

  if (priv->window)
    {
      g_clear_signal_handler (&priv->window_created_handler, display);

      cinnamon_gtk_embed_remove_window_actor (embed);

      _cinnamon_embedded_window_set_actor (priv->window, NULL);

      g_object_unref (priv->window);

      g_signal_handlers_disconnect_by_func (priv->window,
                                            (gpointer)cinnamon_gtk_embed_on_window_destroy,
                                            embed);

      g_signal_handlers_disconnect_by_func (priv->window,
                                            (gpointer)cinnamon_gtk_embed_on_window_mapped,
                                            embed);
    }

  priv->window = window;

  if (priv->window)
    {
      g_object_ref (priv->window);

      _cinnamon_embedded_window_set_actor (priv->window, embed);

      g_signal_connect (priv->window, "destroy",
                        G_CALLBACK (cinnamon_gtk_embed_on_window_destroy), embed);

      g_signal_connect (priv->window, "map",
                        G_CALLBACK (cinnamon_gtk_embed_on_window_mapped), embed);
    }

  clutter_actor_queue_relayout (CLUTTER_ACTOR (embed));
}

static void
cinnamon_gtk_embed_set_property (GObject         *object,
                              guint            prop_id,
                              const GValue    *value,
                              GParamSpec      *pspec)
{
  CinnamonGtkEmbed *embed = CINNAMON_GTK_EMBED (object);

  switch (prop_id)
    {
    case PROP_WINDOW:
      cinnamon_gtk_embed_set_window (embed, (CinnamonEmbeddedWindow *)g_value_get_object (value));
      break;

    default:
      G_OBJECT_WARN_INVALID_PROPERTY_ID (object, prop_id, pspec);
      break;
    }
}

static void
cinnamon_gtk_embed_get_property (GObject         *object,
                              guint            prop_id,
                              GValue          *value,
                              GParamSpec      *pspec)
{
  CinnamonGtkEmbed *embed = CINNAMON_GTK_EMBED (object);
  CinnamonGtkEmbedPrivate *priv = cinnamon_gtk_embed_get_instance_private (embed);

  switch (prop_id)
    {
    case PROP_WINDOW:
      g_value_set_object (value, priv->window);
      break;

    default:
      G_OBJECT_WARN_INVALID_PROPERTY_ID (object, prop_id, pspec);
      break;
    }
}

static void
cinnamon_gtk_embed_get_preferred_width (ClutterActor *actor,
                                     float         for_height,
                                     float        *min_width_p,
                                     float        *natural_width_p)
{
  CinnamonGtkEmbed *embed = CINNAMON_GTK_EMBED (actor);
  CinnamonGtkEmbedPrivate *priv = cinnamon_gtk_embed_get_instance_private (embed);

  if (priv->window
      && gtk_widget_get_visible (GTK_WIDGET (priv->window)))
    {
      GtkRequisition min_req, natural_req;
      gtk_widget_get_preferred_size (GTK_WIDGET (priv->window), &min_req, &natural_req);

      *min_width_p = min_req.width;
      *natural_width_p = natural_req.width;
    }
  else
    *min_width_p = *natural_width_p = 0;
}

static void
cinnamon_gtk_embed_get_preferred_height (ClutterActor *actor,
                                      float         for_width,
                                      float        *min_height_p,
                                      float        *natural_height_p)
{
  CinnamonGtkEmbed *embed = CINNAMON_GTK_EMBED (actor);
  CinnamonGtkEmbedPrivate *priv = cinnamon_gtk_embed_get_instance_private (embed);

  if (priv->window
      && gtk_widget_get_visible (GTK_WIDGET (priv->window)))
    {
      GtkRequisition min_req, natural_req;
      gtk_widget_get_preferred_size (GTK_WIDGET (priv->window), &min_req, &natural_req);

      *min_height_p = min_req.height;
      *natural_height_p = natural_req.height;
    }
  else
    *min_height_p = *natural_height_p = 0;
}

/* CinnamonTrayIcon sends events at the centre of the embedded window.
 * Convert that point to X11 root coordinates without scaling the window
 * itself. Its allocation is already in GDK units.
 */
static void
tray_stage_to_root (int  stage_width, int  stage_height,
                    int  root_width,  int  root_height,
                    int  width,       int  height,
                    int *x,           int *y)
{
  int scale;
  gint64 root_x, root_y;

  /* Only use a uniform integer scale. The root and stage sizes can be
   * temporarily out of sync during monitor reconfiguration.
   */
  if (stage_width <= 0 || stage_height <= 0 ||
      root_width <= stage_width || root_height <= stage_height ||
      root_width % stage_width || root_height % stage_height ||
      width <= 0 || height <= 0)
    return;

  scale = root_width / stage_width;
  if (scale != root_height / stage_height)
    return;

  root_x = ((gint64) *x + width / 2) * scale - width / 2;
  root_y = ((gint64) *y + height / 2) * scale - height / 2;
  if (root_x < G_MINSHORT || root_x > G_MAXSHORT ||
      root_y < G_MINSHORT || root_y > G_MAXSHORT)
    return;

  *x = (int) root_x;
  *y = (int) root_y;
}

static void
sync_embed_geometry (ClutterActor          *actor,
                     const ClutterActorBox *box)
{
  CinnamonGtkEmbed *embed = CINNAMON_GTK_EMBED (actor);
  CinnamonGtkEmbedPrivate *priv = cinnamon_gtk_embed_get_instance_private (embed);
  float wx, wy;
  int x, y;

  if (!priv->window)
    return;

  /* Get the actor's stage coordinates before converting tray icon positions
   * to X11 root coordinates when needed.
   */
  clutter_actor_get_transformed_position (actor, &wx, &wy);

  x = (int) (0.5 + wx);
  y = (int) (0.5 + wy);
  if (meta_is_wayland_compositor () && CINNAMON_IS_TRAY_ICON (actor) &&
      gtk_widget_get_scale_factor (GTK_WIDGET (priv->window)) == 1)
    {
      GdkScreen *screen = gtk_widget_get_screen (GTK_WIDGET (priv->window));
      GdkWindow *root = gdk_screen_get_root_window (screen);
      MetaDisplay *display = cinnamon_global_get_display (cinnamon_global_get ());
      int sw, sh;

      if (display && GDK_IS_X11_WINDOW (root))
        {
          meta_display_get_size (display, &sw, &sh);
          tray_stage_to_root (sw, sh,
                              gdk_window_get_width (root),
                              gdk_window_get_height (root),
                              box->x2 - box->x1, box->y2 - box->y1,
                              &x, &y);
        }
    }

  _cinnamon_embedded_window_allocate (priv->window, x, y,
                                      box->x2 - box->x1,
                                      box->y2 - box->y1);
}

static void
cinnamon_gtk_embed_allocate (ClutterActor          *actor,
                             const ClutterActorBox *box)
{
  CLUTTER_ACTOR_CLASS (cinnamon_gtk_embed_parent_class)->allocate (actor, box);
  sync_embed_geometry (actor, box);
}

static void
cancel_tray_sync (CinnamonGtkEmbedPrivate *priv)
{
  if (priv->sync_stage)
    {
      g_clear_signal_handler (&priv->sync_id, priv->sync_stage);
      g_clear_weak_pointer (&priv->sync_stage);
    }
  priv->sync_id = 0;
}

static void
tray_before_paint (ClutterStage     *stage,
                   CinnamonGtkEmbed *embed)
{
  CinnamonGtkEmbedPrivate *priv = cinnamon_gtk_embed_get_instance_private (embed);
  ClutterActor *actor = CLUTTER_ACTOR (embed);
  ClutterActorBox box;

  cancel_tray_sync (priv);
  if (!clutter_actor_is_mapped (actor) ||
      clutter_actor_get_stage (actor) != CLUTTER_ACTOR (stage))
    return;

  clutter_actor_get_allocation_box (actor, &box);
  sync_embed_geometry (actor, &box);
}

static void
tray_layout_changed (GObject          *object,
                     GParamSpec       *pspec,
                     CinnamonGtkEmbed *embed)
{
  CinnamonGtkEmbedPrivate *priv = cinnamon_gtk_embed_get_instance_private (embed);
  ClutterActor *stage = clutter_actor_get_stage (CLUTTER_ACTOR (embed));

  if (!stage || priv->sync_stage)
    return;
  g_set_weak_pointer (&priv->sync_stage, stage);
  priv->sync_id = g_signal_connect_object (stage, "before-paint",
                                          G_CALLBACK (tray_before_paint), embed, 0);
}

static void
stop_tray_layout (CinnamonGtkEmbed *embed)
{
  CinnamonGtkEmbedPrivate *priv = cinnamon_gtk_embed_get_instance_private (embed);
  g_clear_pointer (&priv->layout_watchers, g_ptr_array_unref);
  cancel_tray_sync (priv);
}

/* Moving the applet can leave the icon's allocation relative to its
 * parent unchanged. Watch the ancestors too, and combine their changes
 * into one update before painting.
 */
static void
watch_tray_layout (CinnamonGtkEmbed *embed)
{
  CinnamonGtkEmbedPrivate *priv = cinnamon_gtk_embed_get_instance_private (embed);
  ClutterActor *node;

  if (!CINNAMON_IS_TRAY_ICON (embed))
    return;
  stop_tray_layout (embed);
  priv->layout_watchers = g_ptr_array_new_with_free_func (g_object_unref);
  for (node = CLUTTER_ACTOR (embed); node; node = clutter_actor_get_parent (node))
    {
      GSignalGroup *group = g_signal_group_new (CLUTTER_TYPE_ACTOR);
      g_signal_group_connect (group, "notify::allocation",
                              G_CALLBACK (tray_layout_changed), embed);
      g_signal_group_set_target (group, node);
      g_ptr_array_add (priv->layout_watchers, group);
    }
  tray_layout_changed (NULL, NULL, embed);
}

static void
cinnamon_gtk_embed_map (ClutterActor *actor)
{
  CinnamonGtkEmbed *embed = CINNAMON_GTK_EMBED (actor);
  CinnamonGtkEmbedPrivate *priv = cinnamon_gtk_embed_get_instance_private (embed);

  _cinnamon_embedded_window_map (priv->window);

  CLUTTER_ACTOR_CLASS (cinnamon_gtk_embed_parent_class)->map (actor);
  watch_tray_layout (embed);
}

static void
cinnamon_gtk_embed_unmap (ClutterActor *actor)
{
  CinnamonGtkEmbed *embed = CINNAMON_GTK_EMBED (actor);
  CinnamonGtkEmbedPrivate *priv = cinnamon_gtk_embed_get_instance_private (embed);

  stop_tray_layout (embed);
  _cinnamon_embedded_window_unmap (priv->window);

  /* The tray can be mapped again before the old window actor is
   * destroyed. Drop it now so the next map watches for its replacement.
   */
  if (CINNAMON_IS_TRAY_ICON (embed))
    cinnamon_gtk_embed_remove_window_actor (embed);

  CLUTTER_ACTOR_CLASS (cinnamon_gtk_embed_parent_class)->unmap (actor);
}

static void
cinnamon_gtk_embed_dispose (GObject *object)
{
  CinnamonGtkEmbed *embed = CINNAMON_GTK_EMBED (object);

  stop_tray_layout (embed);
  G_OBJECT_CLASS (cinnamon_gtk_embed_parent_class)->dispose (object);

  cinnamon_gtk_embed_set_window (embed, NULL);
}

static void
cinnamon_gtk_embed_class_init (CinnamonGtkEmbedClass *klass)
{
  GObjectClass *object_class = G_OBJECT_CLASS (klass);
  ClutterActorClass *actor_class = CLUTTER_ACTOR_CLASS (klass);

  object_class->get_property = cinnamon_gtk_embed_get_property;
  object_class->set_property = cinnamon_gtk_embed_set_property;
  object_class->dispose      = cinnamon_gtk_embed_dispose;

  actor_class->get_preferred_width = cinnamon_gtk_embed_get_preferred_width;
  actor_class->get_preferred_height = cinnamon_gtk_embed_get_preferred_height;
  actor_class->allocate = cinnamon_gtk_embed_allocate;
  actor_class->map = cinnamon_gtk_embed_map;
  actor_class->unmap = cinnamon_gtk_embed_unmap;

  g_object_class_install_property (object_class,
                                   PROP_WINDOW,
                                   g_param_spec_object ("window",
                                                        "Window",
                                                        "CinnamonEmbeddedWindow to embed",
                                                        CINNAMON_TYPE_EMBEDDED_WINDOW,
                                                        G_PARAM_READWRITE | G_PARAM_CONSTRUCT_ONLY));
}

static void
cinnamon_gtk_embed_init (CinnamonGtkEmbed *embed)
{
}

/*
 * Public API
 */
ClutterActor *
cinnamon_gtk_embed_new (CinnamonEmbeddedWindow *window)
{
  g_return_val_if_fail (CINNAMON_IS_EMBEDDED_WINDOW (window), NULL);

  return g_object_new (CINNAMON_TYPE_GTK_EMBED,
                       "window", window,
                       NULL);
}

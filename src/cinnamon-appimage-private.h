/* -*- mode: C; c-file-style: "gnu"; indent-tabs-mode: nil; -*- */
#ifndef __CINNAMON_APPIMAGE_PRIVATE_H__
#define __CINNAMON_APPIMAGE_PRIVATE_H__

#include <glib.h>
#include <clutter/clutter.h>
#include <meta/window.h>

G_BEGIN_DECLS

/* Whether the window belongs to a running AppImage: its process has APPDIR and APPIMAGE
 * set and runs an executable from inside the bundle. */
gboolean     cinnamon_appimage_window_is_appimage (MetaWindow *window);

/* Canonicalized path to the AppImage file from APPIMAGE, or NULL. */
const gchar *cinnamon_appimage_get_path           (MetaWindow *window);

/* Whether a desktop entry's Exec= commandline launches the given AppImage path. */
gboolean     cinnamon_appimage_commandline_matches (const gchar *commandline,
                                                    const gchar *appimage_path);

/* Name= from the .desktop file in the root of the bundle, or NULL. */
const gchar *cinnamon_appimage_get_name           (MetaWindow *window);

/* An icon actor from the icon file in the root of the bundle, or NULL. */
ClutterActor *cinnamon_appimage_create_icon       (MetaWindow *window,
                                                   int         size);

G_END_DECLS

#endif /* __CINNAMON_APPIMAGE_PRIVATE_H__ */

/* -*- mode: C; c-file-style: "gnu"; indent-tabs-mode: nil; -*- */

#include "config.h"

#include <stdlib.h>
#include <string.h>

#include <gio/gio.h>
#include <meta/window.h>

#include "cinnamon-appimage-private.h"
#include "st.h"

static gboolean
path_is_inside (const gchar *path,
                const gchar *dir)
{
  char *real_path = realpath (path, NULL);
  char *real_dir = realpath (dir, NULL);
  gchar *prefix;
  gboolean inside = FALSE;

  if (real_path != NULL && real_dir != NULL)
    {
      prefix = g_strconcat (real_dir, G_DIR_SEPARATOR_S, NULL);
      inside = g_str_has_prefix (real_path, prefix);
      g_free (prefix);
    }

  free (real_path);
  free (real_dir);

  return inside;
}

typedef struct
{
  gchar *appdir;       /* NULL if the window does not belong to an AppImage */
  gchar *appimage_path; /* Canonicalized APPIMAGE path, or NULL */
  gboolean details_loaded;
  gchar *name;         /* Name= of the bundle's .desktop file */
  gchar *icon_file;
} AppImageInfo;

#define APPIMAGE_INFO_KEY "cinnamon-appimage-info"

static void
appimage_info_free (gpointer data)
{
  AppImageInfo *info = data;

  g_free (info->appdir);
  g_free (info->appimage_path);
  g_free (info->name);
  g_free (info->icon_file);
  g_free (info);
}

static AppImageInfo *
get_appimage_info (MetaWindow *window)
{
  AppImageInfo *info = g_object_get_data (G_OBJECT (window), APPIMAGE_INFO_KEY);
  gint pid;
  gchar *path;
  gchar *contents = NULL;
  gsize length = 0, offset = 0;

  if (info != NULL)
    return info;

  pid = meta_window_get_pid (window);

  /* No pid yet: try again on a later request. */
  if (pid <= 0 || meta_window_is_remote (window))
    return NULL;

  info = g_new0 (AppImageInfo, 1);

  path = g_strdup_printf ("/proc/%d/environ", pid);

  if (g_file_get_contents (path, &contents, &length, NULL))
    {
      while (offset < length)
        {
          const gchar *entry = contents + offset;

          if (info->appdir == NULL && g_str_has_prefix (entry, "APPDIR="))
            info->appdir = g_strdup (entry + strlen ("APPDIR="));
          else if (info->appimage_path == NULL &&
                   g_str_has_prefix (entry, "APPIMAGE=") &&
                   entry[strlen ("APPIMAGE=")] != '\0')
            info->appimage_path = g_strdup (entry + strlen ("APPIMAGE="));

          offset += strlen (entry) + 1;
        }
    }

  g_free (contents);
  g_free (path);

  if (info->appdir == NULL ||
      info->appimage_path == NULL ||
      !g_path_is_absolute (info->appdir) ||
      !g_file_test (info->appdir, G_FILE_TEST_IS_DIR))
    {
      g_clear_pointer (&info->appdir, g_free);
      g_clear_pointer (&info->appimage_path, g_free);
    }

  /* APPDIR and APPIMAGE are inherited by everything the AppImage starts, so the process
   * must also be running an executable from inside the bundle. */
  if (info->appdir != NULL)
    {
      gchar *exe_link = g_strdup_printf ("/proc/%d/exe", pid);
      gchar *exe = g_file_read_link (exe_link, NULL);

      if (exe == NULL || !path_is_inside (exe, info->appdir))
        {
          g_clear_pointer (&info->appdir, g_free);
          g_clear_pointer (&info->appimage_path, g_free);
        }

      g_free (exe);
      g_free (exe_link);
    }

  if (info->appimage_path != NULL && g_path_is_absolute (info->appimage_path))
    {
      char *resolved = realpath (info->appimage_path, NULL);

      if (resolved != NULL)
        {
          g_free (info->appimage_path);
          info->appimage_path = g_strdup (resolved);
          free (resolved);
        }
    }

  g_object_set_data_full (G_OBJECT (window), APPIMAGE_INFO_KEY, info, appimage_info_free);

  return info;
}

static AppImageInfo *
get_appimage_details (MetaWindow *window)
{
  AppImageInfo *info = get_appimage_info (window);
  GDir *dir;
  const gchar *filename;
  gchar *icon_name = NULL;
  const gchar *extensions[] = { ".png", ".svg", ".xpm", NULL };
  int i;

  if (info == NULL || info->appdir == NULL)
    return NULL;

  if (info->details_loaded)
    return info;

  info->details_loaded = TRUE;

  dir = g_dir_open (info->appdir, 0, NULL);
  if (dir == NULL)
    return info;

  while ((filename = g_dir_read_name (dir)) != NULL)
    {
      if (g_str_has_suffix (filename, ".desktop"))
        {
          gchar *desktop_path = g_build_filename (info->appdir, filename, NULL);
          GKeyFile *keyfile = g_key_file_new ();

          if (g_key_file_load_from_file (keyfile, desktop_path, G_KEY_FILE_NONE, NULL))
            {
              info->name = g_key_file_get_locale_string (keyfile, G_KEY_FILE_DESKTOP_GROUP,
                                                         G_KEY_FILE_DESKTOP_KEY_NAME, NULL, NULL);
              icon_name = g_key_file_get_string (keyfile, G_KEY_FILE_DESKTOP_GROUP,
                                                 G_KEY_FILE_DESKTOP_KEY_ICON, NULL);
            }

          g_key_file_free (keyfile);
          g_free (desktop_path);
          break;
        }
    }

  g_dir_close (dir);

  if (icon_name != NULL && icon_name[0] != '\0' && !g_path_is_absolute (icon_name))
    {
      for (i = 0; extensions[i] != NULL && info->icon_file == NULL; i++)
        {
          gchar *candidate = g_strconcat (icon_name, extensions[i], NULL);
          gchar *path = g_build_filename (info->appdir, candidate, NULL);

          if (g_file_test (path, G_FILE_TEST_IS_REGULAR) && path_is_inside (path, info->appdir))
            info->icon_file = g_steal_pointer (&path);

          g_free (path);
          g_free (candidate);
        }
    }

  if (info->icon_file == NULL)
    {
      gchar *dir_icon = g_build_filename (info->appdir, ".DirIcon", NULL);

      if (g_file_test (dir_icon, G_FILE_TEST_IS_REGULAR) && path_is_inside (dir_icon, info->appdir))
        info->icon_file = g_steal_pointer (&dir_icon);

      g_free (dir_icon);
    }

  g_free (icon_name);

  return info;
}

static gboolean
path_matches_target (const gchar *path,
                     const gchar *target_real_path)
{
  char *resolved;
  gboolean match;

  if (path == NULL || path[0] == '\0')
    return FALSE;

  if (strcmp (path, target_real_path) == 0)
    return TRUE;

  resolved = realpath (path, NULL);
  if (resolved == NULL)
    return FALSE;

  match = strcmp (resolved, target_real_path) == 0;
  free (resolved);

  return match;
}

static gboolean
command_token_matches_target (const gchar *token,
                              const gchar *target_real_path)
{
  gchar *program_path;
  gboolean match;

  if (token == NULL || token[0] == '\0')
    return FALSE;

  if (g_path_is_absolute (token))
    return path_matches_target (token, target_real_path);

  program_path = g_find_program_in_path (token);
  if (program_path == NULL)
    return FALSE;

  match = path_matches_target (program_path, target_real_path);
  g_free (program_path);

  return match;
}

static gboolean
is_env_command (const gchar *token)
{
  gchar *basename;
  gboolean match;

  if (token == NULL)
    return FALSE;

  basename = g_path_get_basename (token);
  match = strcmp (basename, "env") == 0;
  g_free (basename);

  return match;
}

gboolean
cinnamon_appimage_window_is_appimage (MetaWindow *window)
{
  AppImageInfo *info = get_appimage_info (window);

  return info != NULL && info->appdir != NULL;
}

const gchar *
cinnamon_appimage_get_path (MetaWindow *window)
{
  AppImageInfo *info = get_appimage_info (window);

  return info != NULL ? info->appimage_path : NULL;
}

gboolean
cinnamon_appimage_commandline_matches (const gchar *commandline,
                                       const gchar *appimage_path)
{
  gint argc = 0;
  gchar **argv = NULL;
  gint cmd_idx = 0;
  gint i;
  gboolean matched = FALSE;

  if (commandline == NULL || appimage_path == NULL || !g_path_is_absolute (appimage_path))
    return FALSE;

  if (!g_shell_parse_argv (commandline, &argc, &argv, NULL))
    return FALSE;

  if (argc <= 0)
    {
      g_strfreev (argv);
      return FALSE;
    }

  if (is_env_command (argv[0]))
    {
      gboolean parse_opts = TRUE;

      cmd_idx = 1;
      while (cmd_idx < argc)
        {
          const gchar *arg = argv[cmd_idx];
          const gchar *eq;

          if (parse_opts && strcmp (arg, "--") == 0)
            {
              parse_opts = FALSE;
              cmd_idx++;
              continue;
            }

          if (parse_opts && arg[0] == '-')
            {
              if (strcmp (arg, "-u") == 0 ||
                  strcmp (arg, "-C") == 0 ||
                  strcmp (arg, "-S") == 0 ||
                  strcmp (arg, "--unset") == 0 ||
                  strcmp (arg, "--chdir") == 0 ||
                  strcmp (arg, "--split-string") == 0 ||
                  strcmp (arg, "--block-signal") == 0 ||
                  strcmp (arg, "--default-signal") == 0 ||
                  strcmp (arg, "--ignore-signal") == 0)
                cmd_idx += 2;
              else
                cmd_idx++;
              continue;
            }

          eq = strchr (arg, '=');
          if (eq != NULL && eq > arg && memchr (arg, '/', eq - arg) == NULL)
            {
              parse_opts = FALSE;
              cmd_idx++;
              continue;
            }

          break;
        }
    }

  if (cmd_idx < argc)
    {
      if (command_token_matches_target (argv[cmd_idx], appimage_path))
        matched = TRUE;

      for (i = cmd_idx + 1; !matched && i < argc; i++)
        {
          if (g_path_is_absolute (argv[i]) && path_matches_target (argv[i], appimage_path))
            matched = TRUE;
        }
    }

  g_strfreev (argv);
  return matched;
}

const gchar *
cinnamon_appimage_get_name (MetaWindow *window)
{
  AppImageInfo *info = get_appimage_details (window);

  return info != NULL ? info->name : NULL;
}

ClutterActor *
cinnamon_appimage_create_icon (MetaWindow *window,
                               int         size)
{
  AppImageInfo *info = get_appimage_details (window);
  GFile *file;
  GIcon *icon;
  ClutterActor *actor;

  if (info == NULL || info->icon_file == NULL)
    return NULL;

  file = g_file_new_for_path (info->icon_file);
  icon = g_file_icon_new (file);

  actor = g_object_new (ST_TYPE_ICON,
                        "gicon", icon,
                        "icon-type", ST_ICON_FULLCOLOR,
                        "icon-size", size,
                        NULL);

  g_object_unref (icon);
  g_object_unref (file);

  return actor;
}

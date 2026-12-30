#!/bin/sh
set -eu

cd -- "$(dirname -- "$0")"

glib-compile-schemas --strict schemas/

gjs -c '
const {Gio, GLib} = imports.gi;
const decoder = new TextDecoder();
const metadata = JSON.parse(decoder.decode(GLib.file_get_contents("metadata.json")[1]));
const source = Gio.SettingsSchemaSource.new_from_directory("schemas", null, false);
if (!source.lookup(metadata["settings-schema"], false))
    throw new Error("The metadata settings schema is missing");
for (const file of ARGV) {
    const [, bytes] = GLib.file_get_contents(file);
    Reflect.parse(decoder.decode(bytes), {target: "module", source: file});
    print(`Validated ${file}`);
}
' extension.js island.js mpris.js physics.js prefs.js renderer.js lyrics.js cava.js

printf '%s\n' 'Schema and syntax checks passed.'

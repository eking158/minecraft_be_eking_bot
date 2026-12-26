# Bedrock textures not yet in minecraft-assets

Downloaded 2026-12-17 from Mojang's official Bedrock resource pack samples:
https://github.com/Mojang/bedrock-samples (branch `main`, `resource_pack/textures/…`), kept at the same paths.
Used by `webassets.js` when the `minecraft-assets` package has no picture for an item (sulfur blocks, the sulfur cube's
spawn egg and bucket). These are Mojang's textures, under the terms in that repository.

## Entity models (models/entity, entity, textures/entity)

Downloaded 2026-12-26 from the same repository (`resource_pack/…`, same paths), for the web page's 3D view (`models.js`):
every entity geometry and client entity definition, and the textures those definitions name (`.tga` ones converted to PNG;
any alpha above 0, and alpha 0 over a colour other than (nearly) black or white — the game's dye mask — made opaque; in the villagers' job clothes alpha 0 is always a hole).
The sheep `.tga`s are cut in two by their mask: `sheep_wool.png` / `sheep_baby_wool.png` hold the dyed pixels (alpha over
127), `sheep.png` / `sheep_baby.png` only the rest (the skin). Mojang's files, under the terms in that repository.

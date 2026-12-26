# Bedrock textures not yet in minecraft-assets

Downloaded 2026-12-17 from Mojang's official Bedrock resource pack samples:
https://github.com/Mojang/bedrock-samples (branch `main`, `resource_pack/textures/…`), kept at the same paths.
Used by `webassets.js` when the `minecraft-assets` package has no picture for an item (sulfur blocks, the sulfur cube's
spawn egg and bucket). These are Mojang's textures, under the terms in that repository.

## Entity models (models/entity, entity, textures/entity)

Downloaded 2026-12-26 from the same repository (`resource_pack/…`, same paths), for the web page's 3D view (`models.js`):
every entity geometry and client entity definition, and the textures those definitions name (`.tga` ones converted to PNG;
alpha 0 over a colour — the game's dye mask — made opaque, except in the villagers' job clothes, where it is a hole). Mojang's files, under the terms in that repository.

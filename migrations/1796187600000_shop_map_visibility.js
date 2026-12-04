export const up = pgm => pgm.sql(`
  ALTER TABLE supplier_profiles
    ADD COLUMN visible_to_clients boolean NOT NULL DEFAULT true,
    ADD COLUMN visible_to_shops boolean NOT NULL DEFAULT true,
    ADD COLUMN visible_to_riders boolean NOT NULL DEFAULT true,
    ADD COLUMN map_visibility_version integer NOT NULL DEFAULT 1 CHECK (map_visibility_version > 0);
`);

export const down = () => { throw new Error('Shop visibility requires a forward migration'); };

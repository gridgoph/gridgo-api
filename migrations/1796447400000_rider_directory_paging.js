export const up = pgm => pgm.sql(`
  ALTER TABLE supplier_profiles ADD COLUMN rider_map_key uuid NOT NULL DEFAULT gen_random_uuid();
  CREATE UNIQUE INDEX supplier_profiles_rider_map_key_idx ON supplier_profiles (rider_map_key)
    WHERE visible_to_riders AND NOT is_closed AND home_printer IS NULL;
`);

export const down = pgm => pgm.sql('ALTER TABLE supplier_profiles DROP COLUMN rider_map_key');

/** Guard the rollout settings and index the outstanding shop responses. */
export async function up(pgm) {
  pgm.sql(`
    ALTER TABLE platform_settings ADD CONSTRAINT platform_settings_express_file_replacement_check CHECK (
      (NOT settings ? 'expressFileReplacementEnabled' OR jsonb_typeof(settings->'expressFileReplacementEnabled') = 'boolean')
      AND (NOT settings ? 'expressFileReplacementAcknowledgementRequired'
        OR jsonb_typeof(settings->'expressFileReplacementAcknowledgementRequired') = 'boolean')
    );
  `);
}

export async function down() { throw new Error('Forward-only migration'); }

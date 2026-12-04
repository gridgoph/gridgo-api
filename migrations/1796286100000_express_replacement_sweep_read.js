/** Only pending offers carry the fixed-width UTC deadline used by the sweep. */
export async function up(pgm) {
  pgm.noTransaction();
  pgm.sql(`CREATE INDEX CONCURRENTLY IF NOT EXISTS orders_express_file_replacement_due_idx
    ON orders ((data #>> '{expressOrder,fileReplacementAnswerBy}'))
    WHERE data #>> '{expressOrder,fileReplacementAnswerBy}' IS NOT NULL;`);
}

export async function down() { throw new Error('Forward-only migration'); }

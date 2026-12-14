import { prisma } from "../prisma.js";
import { migratePublication } from "../services/archive-publication-migration.js";

try {
  const result = await migratePublication(process.argv[2], process.argv[3]);
  console.log("PUBLICATION_MIGRATION=" + JSON.stringify(result));
} catch (error) {
  console.error(error instanceof Error ? error.message : "Publication migration failed");
  process.exitCode = 1;
} finally {
  await prisma.$disconnect();
}

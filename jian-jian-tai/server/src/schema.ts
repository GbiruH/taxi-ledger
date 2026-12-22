import { integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

export const snapshots = sqliteTable("snapshots", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  takenAt: integer("taken_at", { mode: "timestamp_ms" }).notNull(),
  payload: text("payload").notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const findings = sqliteTable("findings", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  code: text("code").notNull().unique(),
  dedupeKey: text("dedupe_key").notNull(),
  zone: text("zone").notNull(),
  category: text("category").notNull(),
  projectKey: text("project_key"),
  title: text("title").notNull(),
  original: text("original").notNull(),
  actual: text("actual").notNull(),
  suggestion: text("suggestion").notNull(),
  verb: text("verb").notNull(),
  source: text("source", { enum: ["mechanical", "deep", "both"] }).notNull(),
  verified: integer("verified").notNull().default(0),
  active: integer("active").notNull().default(1),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const jobs = sqliteTable("jobs", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  kind: text("kind").notNull(),
  targetKey: text("target_key").notNull(),
  status: text("status", { enum: ["pending", "done", "cancelled"] })
    .notNull()
    .default("pending"),
  startedAt: integer("started_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  finishedAt: integer("finished_at", { mode: "timestamp_ms" }),
});

export const cardNotes = sqliteTable(
  "card_notes",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    kind: text("kind").notNull(),
    targetKey: text("target_key").notNull(),
    text: text("text").notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (t) => [uniqueIndex("card_notes_kind_target").on(t.kind, t.targetKey)],
);

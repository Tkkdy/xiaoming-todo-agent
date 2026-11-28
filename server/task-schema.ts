import { z } from "zod";

export const titleSchema = z.string().trim().min(1).max(200);
export const dateSchema = z.iso.date();
export const createTaskSchema = z.strictObject({
  title: titleSchema,
  dueDate: dateSchema.optional(),
});
export const updateTaskSchema = createTaskSchema
  .partial()
  .extend({
    done: z.boolean().optional(),
    dueDate: dateSchema.nullable().optional(),
  })
  .refine((fields) => Object.keys(fields).length > 0);

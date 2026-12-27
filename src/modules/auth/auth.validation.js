
import { z } from "zod";

export const registerSchema = z.object({
    name: z.string().trim().min(2).max(100),

    email: z.string()
        .trim()
        .email()
        .max(150)
        .transform(value => value.toLowerCase()),

    phone: z.string()
        .trim()
        .regex(/^\+?[1-9]\d{7,14}$/),

    password: z.string()
        .min(8)
        .max(72)
}).strict();

export const loginSchema = z.object({
    email: z.string()
        .trim()
        .email()
        .max(150)
        .transform(value => value.toLowerCase()),

    password: z.string()
        .min(1)
        .max(72)
}).strict();

export function validate(schema) {
    return (req, res, next) => {
        const result = schema.safeParse(req.body);

        if (!result.success) {
            return res.status(400).json({
                success: false,
                error: {
                    code: "VALIDATION_ERROR",
                    message: "Invalid request data",
                    details: result.error.issues.map(issue => ({
                        field: issue.path.join("."),
                        message: issue.message
                    }))
                }
            });
        }

        req.body = result.data;
        next();
    };
}

import { z } from "zod";

export const createOrderSchema = z.object({
    restaurant_id: z.string().uuid(),
    items: z.array(
        z.object({
            item_name: z.string().trim().min(1).max(150),
            quantity: z.number().int().min(1).max(50),
            unit_price: z.number().min(0).max(100000).refine(
                (value) => Math.abs(value * 100 - Math.round(value * 100)) < 0.000001,
                "Price must have no more than two decimal places."
            )
        }).strict()
    ).min(1).max(30),
    delivery_latitude: z.number().min(-90).max(90),
    delivery_longitude: z.number().min(-180).max(180)
}).strict();

export const updateOrderStatusSchema = z.object({
    status: z.enum(["ACCEPTED", "READY", "PICKED_UP", "DELIVERED", "CANCELLED"]),
    note: z.string().trim().max(500).optional()
}).strict();

export function validate(schema) {
    return function (req, res, next) {
        const result = schema.safeParse(req.body);

        if (!result.success) {
            return res.status(400).json({
                success: false,
                error: {
                    code: "VALIDATION_ERROR",
                    message: "Invalid request data",
                    details: result.error.issues.map((issue) => ({
                        field: issue.path.join("."),
                        message: issue.message
                    }))
                }
            });
        }

        req.validatedBody = result.data;
        next();
    };
}

export function validateOrderId(req, res, next) {
    const result = z.string().uuid().safeParse(req.params.id);

    if (!result.success) {
        return res.status(400).json({
            success: false,
            error: {
                code: "INVALID_ORDER_ID",
                message: "A valid order UUID is required."
            }
        });
    }

    next();
}

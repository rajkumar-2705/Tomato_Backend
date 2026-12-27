import { z } from "zod";

export const locationSchema = z.object({
    latitude: z.number().finite().min(-90).max(90),
    longitude: z.number().finite().min(-180).max(180)
}).strict();

export const offerStatusQuerySchema = z.object({
    status: z.enum(["PENDING", "ACCEPTED", "REJECTED", "EXPIRED", "CANCELLED"]).optional()
});

export function validateLocation(req, res, next) {
    const result = locationSchema.safeParse(req.body);

    if (!result.success) {
        return res.status(400).json({
            success: false,
            error: {
                code: "VALIDATION_ERROR",
                message: "Invalid rider location.",
                details: result.error.issues
            }
        });
    }

    req.validatedBody = result.data;
    next();
}

export function validateRiderId(req, res, next) {
    const result = z.string().uuid().safeParse(req.params.id);

    if (!result.success) {
        return res.status(400).json({
            success: false,
            error: {
                code: "INVALID_RIDER_ID",
                message: "A valid rider UUID is required."
            }
        });
    }

    next();
}

export function validateOfferId(req, res, next) {
    const result = z.string().uuid().safeParse(req.params.offerId);

    if (!result.success) {
        return res.status(400).json({
            success: false,
            error: {
                code: "INVALID_OFFER_ID",
                message: "A valid offer UUID is required."
            }
        });
    }

    next();
}

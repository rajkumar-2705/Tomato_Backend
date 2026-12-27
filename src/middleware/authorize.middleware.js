
import { AppError } from "../utils/errors.js";

export function authorize(...allowedRoles) {
    return (req, res, next) => {
        if (!req.user) {
            return next(
                new AppError(
                    401,
                    "UNAUTHORIZED",
                    "Authentication required"
                )
            );
        }

        if (!allowedRoles.includes(req.user.role)) {
            return next(
                new AppError(
                    403,
                    "FORBIDDEN",
                    "You do not have permission to access this resource"
                )
            );
        }

        next();
    };
}

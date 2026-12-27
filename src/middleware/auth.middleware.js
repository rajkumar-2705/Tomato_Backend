
import jwt from "jsonwebtoken";
import { AppError } from "../utils/errors.js";

const allowedRoles = [
    "customer",
    "restaurant",
    "rider",
    "admin"
];

export function authenticate(req, res, next) {
    const authorization = req.headers.authorization;

    if (!authorization || !authorization.startsWith("Bearer ")) {
        return next(
            new AppError(
                401,
                "UNAUTHORIZED",
                "Authentication token is required"
            )
        );
    }

    const token = authorization.slice(7).trim();

    try {
        const secret = process.env.JWT_SECRET;

        if (!secret) {
            throw new Error("JWT_SECRET is not configured");
        }

        const decoded = jwt.verify(token, secret);

        if (
            typeof decoded === "string" ||
            !decoded.sub ||
            !allowedRoles.includes(decoded.role)
        ) {
            throw new Error("Invalid token payload");
        }

        req.user = {
            id: decoded.sub,
            role: decoded.role
        };

        next();

    } catch (error) {
        if (error.message === "JWT_SECRET is not configured") {
            return next(error);
        }

        return next(
            new AppError(
                401,
                "INVALID_TOKEN",
                "Invalid or expired authentication token"
            )
        );
    }
}

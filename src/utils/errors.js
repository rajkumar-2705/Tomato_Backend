
export class AppError extends Error {
    constructor(statusCode, code, message, details = null) {
        super(message);

        this.statusCode = statusCode;
        this.code = code;
        this.details = details;

        Error.captureStackTrace(this, this.constructor);
    }
}

export function errorHandler(err, req, res, next) {
    const statusCode = err.statusCode || 500;

    if (statusCode >= 500) {
        console.error(err);
    }

    res.status(statusCode).json({
        success: false,
        error: {
            code: err.code || "INTERNAL_SERVER_ERROR",
            message: statusCode >= 500
                ? "An unexpected server error occurred"
                : err.message,
            ...(err.details ? { details: err.details } : {})
        }
    });
}

import { Router } from "express";

import {
    register,
    login,
    getMe
} from "./auth.controller.js";

import {
    validate,
    registerSchema,
    loginSchema
} from "./auth.validation.js";

import { authenticate } from "../../middleware/auth.middleware.js";
import { asyncHandler } from "../../utils/asyncHandler.js";

const router = Router();

router.post(
    "/register",
    validate(registerSchema),
    asyncHandler(register)
);

router.post(
    "/login",
    validate(loginSchema),
    asyncHandler(login)
);

router.get(
    "/me",
    authenticate,
    asyncHandler(getMe)
);

export default router;

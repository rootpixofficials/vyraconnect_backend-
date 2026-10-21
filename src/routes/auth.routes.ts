import { Router } from 'express';
import { sendOtp, verifyOtp } from '../controllers/auth.controller';

const router = Router();

// OTP Authentication Endpoints
router.post('/otp/send', sendOtp);
router.post('/otp/verify', verifyOtp);

// Aliases for convenience
router.post('/login/otp/send', sendOtp);
router.post('/login/otp/verify', verifyOtp);

export default router;

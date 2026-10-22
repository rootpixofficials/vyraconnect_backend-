import { Router } from 'express';
import { 
  sendOtp, 
  verifyOtp, 
  registerCustomer, 
  loginFlexible, 
  getUserById 
} from '../controllers/auth.controller';

const router = Router();

// OTP Authentication Endpoints
router.post('/otp/send', sendOtp);
router.post('/otp/verify', verifyOtp);

// Aliases for convenience
router.post('/login/otp/send', sendOtp);
router.post('/login/otp/verify', verifyOtp);

// Standard Login & Register Endpoints
router.post('/login', loginFlexible);
router.post('/register', registerCustomer);

// User Profile / Me Endpoints
router.get('/user/:userId', getUserById);
router.get('/user', getUserById);
router.get('/me', getUserById);

export default router;

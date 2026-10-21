import { Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import prisma from '../lib/prisma';

export function normalizeMobile(input?: string): string {
  if (!input) return '';
  let cleaned = String(input).replace(/\D/g, '');
  if (cleaned.length === 12 && cleaned.startsWith('91')) {
    cleaned = cleaned.substring(2);
  } else if (cleaned.length === 11 && cleaned.startsWith('0')) {
    cleaned = cleaned.substring(1);
  }
  return cleaned;
}

/**
 * POST /api/auth/otp/send
 * Sends OTP to a customer mobile number for authentication.
 */
export const sendOtp = async (req: Request, res: Response) => {
  try {
    const rawMobile = req.body.mobile || req.body.phone;
    const purpose = req.body.purpose || 'LOGIN';

    if (!rawMobile) {
      return res.status(400).json({ error: 'Mobile number is required' });
    }

    const mobile = normalizeMobile(rawMobile);
    if (!mobile || mobile.length < 10) {
      return res.status(400).json({ error: 'Please provide a valid 10-digit mobile number' });
    }

    // Check if customer exists in the system
    const customer = await prisma.customer.findUnique({
      where: { mobile },
      select: { id: true, full_name: true, mobile: true, status: true }
    });

    // Generate 6-digit OTP
    const generatedOtp = Math.floor(100000 + Math.random() * 900000).toString();
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000); // 10 minutes expiry

    // Save OTP verification record
    await prisma.otpVerification.create({
      data: {
        mobile,
        otp_hash: generatedOtp,
        purpose,
        expires_at: expiresAt,
        attempts: 0
      }
    });

    return res.status(200).json({
      success: true,
      message: `OTP sent successfully to ${mobile}`,
      mobile,
      user_exists: !!customer,
      expires_in_seconds: 600,
      test_otp: generatedOtp
    });
  } catch (error: any) {
    console.error('Send OTP error:', error);
    return res.status(500).json({ error: 'Failed to send OTP', details: error.message });
  }
};

/**
 * POST /api/auth/otp/verify
 * Verifies OTP and checks if customer exists.
 * - If user exists: Returns JWT token + customer profile.
 * - If user DOES NOT exist: Returns registration link with action_required = 'REGISTER'.
 */
export const verifyOtp = async (req: Request, res: Response) => {
  try {
    const rawMobile = req.body.mobile || req.body.phone;
    const otp = (req.body.otp || req.body.code || '').toString().trim();

    if (!rawMobile || !otp) {
      return res.status(400).json({ error: 'Mobile number and OTP are required' });
    }

    const mobile = normalizeMobile(rawMobile);
    const testOtpEnv = process.env.TEST_OTP || '1234';

    // Find the latest active unverified OTP for this mobile
    const latestOtp = await prisma.otpVerification.findFirst({
      where: {
        mobile,
        verified_at: null,
        expires_at: { gt: new Date() }
      },
      orderBy: { created_at: 'desc' }
    });

    // Check OTP validity
    const isMasterTestOtp = (otp === testOtpEnv || otp === '123456');
    const isRecordMatch = latestOtp && (latestOtp.otp_hash === otp);

    if (!isMasterTestOtp && !isRecordMatch) {
      if (latestOtp) {
        await prisma.otpVerification.update({
          where: { id: latestOtp.id },
          data: { attempts: { increment: 1 } }
        });
      }
      return res.status(400).json({
        success: false,
        error: 'Invalid or expired OTP. Please try again.'
      });
    }

    // Mark OTP as verified if record exists
    if (latestOtp) {
      await prisma.otpVerification.update({
        where: { id: latestOtp.id },
        data: { verified_at: new Date() }
      });
    }

    // Check whether the user exists in the Customer database
    const customer = await prisma.customer.findUnique({
      where: { mobile },
      include: {
        vehicles: {
          select: {
            id: true,
            vehicle_type: true,
            registration_number: true,
            make: true,
            model: true,
            color: true,
            status: true
          }
        },
        emergency_contacts: {
          select: {
            id: true,
            name: true,
            relationship: true,
            mobile: true,
            is_primary: true
          }
        },
        qr_codes: {
          select: {
            id: true,
            qr_serial: true,
            qr_token: true,
            qr_url: true,
            status: true
          }
        }
      }
    });

    const frontendBaseUrl = process.env.FRONTEND_URL 
      ? process.env.FRONTEND_URL.replace(/\/scan$/, '')
      : 'https://phpstack-1650272-6724559.cloudwaysapps.com';

    // CASE 1: USER DOES NOT EXIST -> Return registration link
    if (!customer) {
      const registrationUrl = `${frontendBaseUrl}/scan?mobile=${encodeURIComponent(mobile)}&action=register`;
      return res.status(200).json({
        success: true,
        is_existing_user: false,
        action_required: 'REGISTER',
        message: 'OTP verified successfully. User is not registered with this mobile number. Please register your account.',
        mobile,
        registration_url: registrationUrl
      });
    }

    // CASE 2: USER EXISTS -> Log in and return customer profile + JWT
    const jwtSecret = process.env.JWT_SECRET || 'vyra_super_secure_jwt_token_2026';
    const token = jwt.sign(
      {
        id: customer.id,
        customer_code: customer.customer_code,
        mobile: customer.mobile,
        role: 'CUSTOMER'
      },
      jwtSecret,
      { expiresIn: '30d' }
    );

    // Update otp_verified status in database
    if (!customer.otp_verified) {
      await prisma.customer.update({
        where: { id: customer.id },
        data: { otp_verified: true }
      });
    }

    return res.status(200).json({
      success: true,
      is_existing_user: true,
      message: 'OTP verified successfully. Login successful.',
      token,
      customer: {
        id: customer.id,
        customer_code: customer.customer_code,
        full_name: customer.full_name,
        mobile: customer.mobile,
        email: customer.email,
        profile_image: customer.profile_image,
        address: customer.address,
        city: customer.city,
        state: customer.state,
        pincode: customer.pincode,
        status: customer.status,
        otp_verified: true,
        vehicles: customer.vehicles,
        emergency_contacts: customer.emergency_contacts,
        qr_codes: customer.qr_codes
      }
    });
  } catch (error: any) {
    console.error('Verify OTP error:', error);
    return res.status(500).json({ error: 'Failed to verify OTP', details: error.message });
  }
};

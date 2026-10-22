import { Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import prisma from '../lib/prisma';

/**
 * Normalizes input phone/mobile to standard 10-digit number.
 * Handles +91, 91, leading 0s, spaces, dashes, etc.
 */
export function normalizeMobile(input?: string): string {
  if (!input) return '';
  let cleaned = String(input).replace(/\D/g, '');
  
  // Strip leading 0s if length > 10
  while (cleaned.length > 10 && cleaned.startsWith('0')) {
    cleaned = cleaned.substring(1);
  }
  // Strip India country code 91 if length is 12
  if (cleaned.length === 12 && cleaned.startsWith('91')) {
    cleaned = cleaned.substring(2);
  }
  // If still longer than 10, slice the last 10 digits
  if (cleaned.length > 10) {
    cleaned = cleaned.slice(-10);
  }
  return cleaned;
}

/**
 * Generates all search variations for a mobile number (+91, 91, 0, raw, clean).
 */
export function getMobileVariants(input?: string): string[] {
  if (!input) return [];
  const raw = String(input).trim();
  const normalized = normalizeMobile(raw);
  const variants = new Set<string>();
  if (raw) variants.add(raw);
  if (normalized) {
    variants.add(normalized);
    variants.add(`+91${normalized}`);
    variants.add(`91${normalized}`);
    variants.add(`0${normalized}`);
    variants.add(`+91 ${normalized}`);
  }
  return Array.from(variants);
}

/**
 * Robustly finds customer by mobile number across all country code & formatting variants.
 * If found and the stored mobile isn't clean 10-digits, auto-updates it in the DB.
 */
export async function findCustomerByMobile(input?: string, includeRelations = true) {
  if (!input) return null;
  const raw = String(input).trim();
  const normalized = normalizeMobile(raw);
  const variants = getMobileVariants(raw);

  const includeConfig = includeRelations ? {
    vehicles: {
      select: {
        id: true,
        vehicle_type: true,
        registration_number: true,
        make: true,
        model: true,
        variant: true,
        color: true,
        manufacturing_year: true,
        fuel_type: true,
        status: true,
        created_at: true
      }
    },
    emergency_contacts: {
      select: {
        id: true,
        name: true,
        relationship: true,
        mobile: true,
        priority: true,
        is_primary: true,
        status: true
      }
    },
    qr_codes: {
      select: {
        id: true,
        qr_serial: true,
        qr_token: true,
        qr_url: true,
        status: true,
        activated_at: true,
        expires_at: true
      }
    }
  } : undefined;

  let customer = await prisma.customer.findFirst({
    where: {
      OR: [
        { mobile: { in: variants } },
        ...(normalized ? [{ mobile: { endsWith: normalized } }] : [])
      ]
    },
    include: includeConfig
  });

  // Auto-normalize stored mobile if needed
  if (customer && normalized && customer.mobile !== normalized) {
    try {
      await prisma.customer.update({
        where: { id: customer.id },
        data: { mobile: normalized }
      });
      customer.mobile = normalized;
    } catch {
      // Ignore unique constraint race condition
    }
  }

  return customer;
}

/**
 * Standardizes customer object with universal aliases (name, phone, userId).
 */
export function formatCustomerResponse(customer: any) {
  if (!customer) return null;
  return {
    id: customer.id,
    userId: customer.id,
    customer_code: customer.customer_code,
    full_name: customer.full_name,
    name: customer.full_name,
    mobile: customer.mobile,
    phone: customer.mobile,
    email: customer.email,
    profile_image: customer.profile_image,
    address: customer.address,
    city: customer.city,
    state: customer.state,
    pincode: customer.pincode,
    status: customer.status,
    otp_verified: Boolean(customer.otp_verified),
    created_at: customer.created_at,
    updated_at: customer.updated_at,
    vehicles: customer.vehicles || [],
    emergency_contacts: customer.emergency_contacts || [],
    qr_codes: customer.qr_codes || []
  };
}

/**
 * POST /api/auth/otp/send
 * Sends OTP to a customer mobile number for authentication.
 */
export const sendOtp = async (req: Request, res: Response) => {
  try {
    const rawMobile = req.body.mobile || req.body.phone || req.body.username;
    const purpose = req.body.purpose || 'LOGIN';

    if (!rawMobile) {
      return res.status(400).json({ success: false, error: 'Mobile number is required' });
    }

    const mobile = normalizeMobile(rawMobile);
    if (!mobile || mobile.length < 10) {
      return res.status(400).json({ success: false, error: 'Please provide a valid 10-digit mobile number' });
    }

    // Check if customer exists in the system (smart check matching any variant)
    const customer = await findCustomerByMobile(rawMobile, false);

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
      is_existing_user: !!customer,
      expires_in_seconds: 600,
      test_otp: generatedOtp
    });
  } catch (error: any) {
    console.error('Send OTP error:', error);
    return res.status(500).json({ success: false, error: 'Failed to send OTP', details: error.message });
  }
};

/**
 * POST /api/auth/otp/verify
 * Verifies OTP and logs in existing customer or informs new customer to register.
 */
export const verifyOtp = async (req: Request, res: Response) => {
  try {
    const rawMobile = req.body.mobile || req.body.phone || req.body.username;
    const otp = (req.body.otp || req.body.code || '').toString().trim();

    if (!rawMobile || !otp) {
      return res.status(400).json({ success: false, error: 'Mobile number and OTP are required' });
    }

    const mobile = normalizeMobile(rawMobile);
    const variants = getMobileVariants(rawMobile);
    const testOtpEnv = process.env.TEST_OTP || '1234';

    // Find the latest active unverified OTP for this mobile
    const latestOtp = await prisma.otpVerification.findFirst({
      where: {
        OR: [
          { mobile },
          { mobile: { in: variants } }
        ],
        expires_at: { gt: new Date() }
      },
      orderBy: { created_at: 'desc' }
    });

    // Check OTP validity: supports master test OTPs or latest created OTP match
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

    // Check whether the user exists in Customer database using smart variant matching
    const customer = await findCustomerByMobile(rawMobile, true);

    const frontendBaseUrl = process.env.FRONTEND_URL 
      ? process.env.FRONTEND_URL.replace(/\/scan$/, '')
      : 'https://phpstack-1650272-6724559.cloudwaysapps.com';

    // CASE 1: USER DOES NOT EXIST -> Return registration requirement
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
      customer.otp_verified = true;
    }

    const formatted = formatCustomerResponse(customer);

    return res.status(200).json({
      success: true,
      is_existing_user: true,
      message: 'OTP verified successfully. Login successful.',
      token,
      user: formatted,
      customer: formatted,
      data: formatted
    });
  } catch (error: any) {
    console.error('Verify OTP error:', error);
    return res.status(500).json({ success: false, error: 'Failed to verify OTP', details: error.message });
  }
};

/**
 * POST /api/auth/register or POST /api/register
 * Direct self-service customer registration and activation.
 * Gracefully handles already existing users by updating their record and issuing a session token.
 */
export const registerCustomer = async (req: Request, res: Response) => {
  try {
    const {
      fullName,
      name,
      mobile: rawMobile,
      phone,
      email,
      address,
      city,
      state,
      pincode,
      vehicleType,
      registrationNumber,
      make,
      model,
      color,
      emergencyName,
      emergencyMobile,
      emergencyRelationship,
      token,
      qr_token
    } = req.body;

    const inputMobile = rawMobile || phone;
    if (!inputMobile) {
      return res.status(400).json({ success: false, error: 'Mobile number is required' });
    }

    const mobile = normalizeMobile(inputMobile);
    if (!mobile || mobile.length < 10) {
      return res.status(400).json({ success: false, error: 'Please provide a valid 10-digit mobile number' });
    }

    const customerName = fullName || name || 'Customer';

    // Check if customer already exists using smart mobile matching
    let customer = await findCustomerByMobile(inputMobile, true);

    const now = new Date();

    if (customer) {
      // Customer already exists! Update their profile details if new information provided
      const updateData: any = {};
      if (fullName || name) updateData.full_name = customerName;
      if (email && !customer.email) updateData.email = email;
      if (address && !customer.address) updateData.address = address;
      if (city && !customer.city) updateData.city = city;
      if (state && !customer.state) updateData.state = state;
      if (pincode && !customer.pincode) updateData.pincode = pincode;
      updateData.otp_verified = true;

      if (Object.keys(updateData).length > 0) {
        await prisma.customer.update({
          where: { id: customer.id },
          data: updateData
        });
      }
    } else {
      // Create new customer
      const customer_code = `CUST-${Math.floor(100000 + Math.random() * 900000)}`;
      customer = await prisma.customer.create({
        data: {
          customer_code,
          full_name: customerName,
          mobile,
          email: email || null,
          address: address || null,
          city: city || null,
          state: state || null,
          pincode: pincode || null,
          otp_verified: true,
          status: 'ACTIVE'
        },
        include: {
          vehicles: true,
          emergency_contacts: true,
          qr_codes: true
        }
      });
    }

    // Add Vehicle if registrationNumber is provided and not already attached
    if (registrationNumber && String(registrationNumber).trim()) {
      const cleanPlate = String(registrationNumber).trim().toUpperCase();
      const existingVehicle = await prisma.vehicle.findUnique({
        where: { registration_number: cleanPlate }
      });
      if (!existingVehicle) {
        await prisma.vehicle.create({
          data: {
            customer_id: customer.id,
            vehicle_type: vehicleType || 'Four Wheeler',
            registration_number: cleanPlate,
            make: make || null,
            model: model || null,
            color: color || null,
            status: 'ACTIVE'
          }
        });
      } else if (existingVehicle.customer_id !== customer.id) {
        // Re-link vehicle to this customer
        await prisma.vehicle.update({
          where: { id: existingVehicle.id },
          data: { customer_id: customer.id }
        });
      }
    }

    // Add Emergency Contact if provided
    if (emergencyName && emergencyMobile) {
      const cleanEmerMobile = normalizeMobile(emergencyMobile);
      const existingContact = await prisma.emergencyContact.findFirst({
        where: { customer_id: customer.id, mobile: cleanEmerMobile }
      });
      if (!existingContact) {
        await prisma.emergencyContact.create({
          data: {
            customer_id: customer.id,
            name: emergencyName,
            relationship: emergencyRelationship || 'Family',
            mobile: cleanEmerMobile,
            is_primary: true
          }
        });
      }
    }

    // Link QR code if token provided
    const targetToken = token || qr_token;
    if (targetToken) {
      const qr = await prisma.qrCode.findUnique({ where: { qr_token: targetToken } });
      if (qr && qr.status !== 'BLOCKED' && qr.status !== 'EXPIRED') {
        const expiresAt = new Date(now);
        expiresAt.setFullYear(expiresAt.getFullYear() + 10);
        await prisma.qrCode.update({
          where: { id: qr.id },
          data: {
            customer_id: customer.id,
            status: 'ACTIVE',
            activated_at: now,
            expires_at: expiresAt
          }
        });
        await prisma.qrAuditLog.create({
          data: {
            qr_id: qr.id,
            customer_id: customer.id,
            action: 'ACTIVATED',
            reason: 'Customer registration linking',
            old_status: qr.status,
            new_status: 'ACTIVE'
          }
        });
      }
    }

    // Fetch refreshed customer with all updated relations
    const refreshed = await findCustomerByMobile(customer.mobile, true);
    const formatted = formatCustomerResponse(refreshed || customer);

    // Generate JWT token
    const jwtSecret = process.env.JWT_SECRET || 'vyra_super_secure_jwt_token_2026';
    const jwtToken = jwt.sign(
      {
        id: customer.id,
        customer_code: customer.customer_code,
        mobile: customer.mobile,
        role: 'CUSTOMER'
      },
      jwtSecret,
      { expiresIn: '30d' }
    );

    return res.status(200).json({
      success: true,
      message: 'Account registered and activated successfully',
      token: jwtToken,
      user: formatted,
      customer: formatted,
      data: formatted
    });
  } catch (error: any) {
    console.error('Customer registration error:', error);
    return res.status(500).json({
      success: false,
      error: 'Registration failed',
      details: error.message
    });
  }
};

/**
 * POST /api/auth/login or POST /api/login
 * Flexible login handler supporting OTP verification, OTP sending, or credential login.
 */
export const loginFlexible = async (req: Request, res: Response) => {
  // If OTP is provided, execute verifyOtp
  if (req.body.otp || req.body.code) {
    return verifyOtp(req, res);
  }
  // If password provided and username/mobile:
  if (req.body.password && (req.body.username || req.body.mobile)) {
    const identifier = req.body.username || req.body.mobile;
    const user = await prisma.user.findFirst({
      where: {
        OR: [
          { username: identifier },
          { mobile: identifier }
        ]
      }
    });
    if (user) {
      const bcrypt = require('bcryptjs');
      const isMatch = await bcrypt.compare(req.body.password, user.password_hash);
      if (isMatch) {
        const jwtSecret = process.env.JWT_SECRET || 'vyra_super_secure_jwt_token_2026';
        const token = jwt.sign(
          { id: user.id, username: user.username, role: user.role },
          jwtSecret,
          { expiresIn: '30d' }
        );
        return res.status(200).json({
          success: true,
          token,
          user: { id: user.id, name: user.name, username: user.username, role: user.role }
        });
      }
      return res.status(401).json({ success: false, error: 'Invalid password' });
    }
  }
  // If only mobile is provided: send OTP
  if (req.body.mobile || req.body.phone) {
    return sendOtp(req, res);
  }
  return res.status(400).json({
    success: false,
    error: 'Please provide mobile number to receive OTP, or credentials to login'
  });
};

/**
 * GET /api/user/:userId or GET /api/user/:id or GET /api/user
 * Dedicated "User Get by UserId" API endpoint.
 * Accepts userId/id from path params, query string (?userId=... / ?id=...), body, or Bearer token.
 */
export const getUserById = async (req: Request, res: Response) => {
  try {
    const rawId = req.params.userId || req.params.id || req.query.userId || req.query.id || req.body?.userId || req.body?.id;
    let identifier = rawId ? String(rawId).trim() : '';

    // If identifier not provided in params/query, try Authorization header
    if (!identifier) {
      const authHeader = req.headers.authorization;
      if (authHeader && authHeader.startsWith('Bearer ')) {
        try {
          const token = authHeader.split(' ')[1];
          const jwtSecret = process.env.JWT_SECRET || 'vyra_super_secure_jwt_token_2026';
          const decoded: any = jwt.verify(token, jwtSecret);
          identifier = decoded.id || decoded.mobile || '';
        } catch {
          // Token invalid, proceed to check query
        }
      }
    }

    if (!identifier) {
      return res.status(400).json({
        success: false,
        error: 'User ID (userId / id) is required in path, query parameter, or Bearer token'
      });
    }

    const includeRelations = {
      vehicles: {
        select: {
          id: true,
          vehicle_type: true,
          registration_number: true,
          make: true,
          model: true,
          variant: true,
          color: true,
          manufacturing_year: true,
          fuel_type: true,
          status: true,
          created_at: true
        }
      },
      emergency_contacts: {
        select: {
          id: true,
          name: true,
          relationship: true,
          mobile: true,
          priority: true,
          is_primary: true,
          status: true
        }
      },
      qr_codes: {
        select: {
          id: true,
          qr_serial: true,
          qr_token: true,
          qr_url: true,
          status: true,
          activated_at: true,
          expires_at: true
        }
      }
    };

    // 1. Search Customer by UUID id
    let customer = await prisma.customer.findUnique({
      where: { id: identifier },
      include: includeRelations
    }).catch(() => null);

    // 2. Search Customer by customer_code (e.g., CUST-598574)
    if (!customer) {
      customer = await prisma.customer.findUnique({
        where: { customer_code: identifier },
        include: includeRelations
      }).catch(() => null);
    }

    // 3. Search Customer by mobile
    if (!customer) {
      customer = await findCustomerByMobile(identifier, true);
    }

    // 4. If found as Customer, format and return!
    if (customer) {
      const formatted = formatCustomerResponse(customer);
      return res.status(200).json({
        success: true,
        user: formatted,
        customer: formatted,
        data: formatted
      });
    }

    // 5. Search User (Admin user)
    const adminUser = await prisma.user.findFirst({
      where: {
        OR: [
          { id: identifier },
          { username: identifier }
        ]
      },
      select: {
        id: true,
        name: true,
        username: true,
        mobile: true,
        role: true,
        status: true,
        created_at: true
      }
    }).catch(() => null);

    if (adminUser) {
      const formattedAdmin = {
        id: adminUser.id,
        userId: adminUser.id,
        name: adminUser.name,
        full_name: adminUser.name,
        username: adminUser.username,
        mobile: adminUser.mobile,
        role: adminUser.role,
        status: adminUser.status,
        created_at: adminUser.created_at,
        vehicles: [],
        emergency_contacts: [],
        qr_codes: []
      };
      return res.status(200).json({
        success: true,
        user: formattedAdmin,
        customer: formattedAdmin,
        data: formattedAdmin
      });
    }

    return res.status(404).json({
      success: false,
      error: `User not found with identifier: ${identifier}`
    });
  } catch (error: any) {
    console.error('Get user by id error:', error);
    return res.status(500).json({
      success: false,
      error: 'Failed to retrieve user',
      details: error.message
    });
  }
};

import crypto from 'crypto';
import { Request, Response } from 'express';
import { readAuth, signCustomerToken, verifyRegistrationToken } from '../lib/auth';
import prisma from '../lib/prisma';
import { QrService } from '../services/qr.service';
import { normalizeMobile, findCustomerByMobile, formatCustomerResponse, isValidIndianMobile } from './auth.controller';

/** What a public scan may reveal: the tag, the vehicle(s), and names for the call buttons. No email or address. */
function publicQr(qr: any, status: string) {
  const c = qr.customer;
  return {
    id: qr.id,
    qr_serial: qr.qr_serial,
    qr_token: qr.qr_token,
    qr_url: qr.qr_url,
    product_type: qr.product_type,
    status,
    activated_at: qr.activated_at,
    expires_at: qr.expires_at,
    customer: c ? {
      id: c.id,
      full_name: c.full_name,
      mobile: c.mobile,
      vehicles: (c.vehicles || []).filter((v: any) => v.status !== 'BLOCKED').map((v: any) => ({
        id: v.id, vehicle_type: v.vehicle_type, registration_number: v.registration_number,
        make: v.make, model: v.model, color: v.color, status: v.status
      })),
      emergency_contacts: (c.emergency_contacts || []).filter((e: any) => e.status !== 'INACTIVE').map((e: any) => ({
        id: e.id, name: e.name, relationship: e.relationship, mobile: e.mobile,
        is_primary: e.is_primary, priority: e.priority, status: e.status
      }))
    } : null
  };
}
import { recordRecentScan, latestScan, redirectReviewNumber } from './exotel.controller';

export const getScanDetails = async (req: Request, res: Response) => {
  try {
    const { token } = req.params;
    if (!token) return res.status(400).json({ error: 'Token is required' });

    const qr = await prisma.qrCode.findUnique({
      where: { qr_token: token },
      include: {
        customer: {
          include: {
            vehicles: true,
            emergency_contacts: true
          }
        }
      }
    });

    if (!qr) return res.status(404).json({ error: 'Invalid QR Code' });

    // Track Scan Request Info
    const ua = req.headers['user-agent'] || '';
    const ip = req.headers['x-forwarded-for'] || req.socket.remoteAddress || '';
    
    // Validate Expiry dynamically
    let currentStatus = qr.status;
    if (currentStatus === 'ACTIVE' && qr.expires_at && new Date() > qr.expires_at) {
      currentStatus = 'EXPIRED';
      // Auto-update DB if expired
      await prisma.qrCode.update({ where: { id: qr.id }, data: { status: 'EXPIRED' } });
    }

    let scanResult = 'SUCCESS';
    if (currentStatus === 'BLOCKED') scanResult = 'BLOCKED_REJECT';
    else if (currentStatus === 'REPLACED') scanResult = 'REPLACED_REJECT';
    else if (currentStatus === 'EXPIRED') scanResult = 'EXPIRED_REJECT';

    // Log the scan asynchronously
    prisma.qrScanLog.create({
      data: {
        qr_id: qr.id,
        scan_result: scanResult,
        resulting_status: currentStatus,
        device_type: ua.includes('Mobile') ? 'Mobile' : 'Desktop',
        browser: ua,
        ip_address: String(ip),
      }
    }).catch(err => console.error('Failed to log scan:', err));

    // Handle Rejected States
    if (currentStatus === 'BLOCKED') {
      return res.status(403).json({ error: 'This QR code has been blocked.', status: currentStatus, qr: { status: currentStatus } });
    }
    if (currentStatus === 'REPLACED') {
      return res.status(403).json({ error: 'This QR code has been replaced with a newer version.', status: currentStatus, qr: { status: currentStatus } });
    }
    if (currentStatus === 'EXPIRED') {
      return res.status(403).json({ error: 'This QR code has expired.', status: currentStatus, qr: { status: currentStatus } });
    }

    if (qr.customer?.mobile) {
      const vehiclePlate = qr.customer.vehicles?.[0]?.registration_number || 'UNKNOWN';
      // Only set initial fallback if not actively primed by user button tap within last 3 minutes
      if (!latestScan || (Date.now() - latestScan.timestamp > 3 * 60 * 1000)) {
        recordRecentScan({
          token: qr.qr_token,
          targetNumber: redirectReviewNumber(qr.customer.mobile),
          targetType: 'owner',
          targetName: qr.customer.full_name || 'Vehicle Owner',
          plateNumber: vehiclePlate
        });
      }
    }

    return res.status(200).json({ qr: publicQr(qr, currentStatus) });
  } catch (error) {
    console.error('Scan detail error:', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
};

export const registerQr = async (req: Request, res: Response) => {
  try {
    const { token } = req.params;
    const { 
      fullName, name, mobile: rawMobile, phone, email, address, city, state, pincode, 
      vehicleType, registrationNumber, make, model, color,
      emergencyName, emergencyRelationship, emergencyMobile
    } = req.body;

    // Proof of the mobile number: the registration pass from /auth/otp/verify (or a customer session).
    const session = readAuth(req);
    const verifiedMobile = session?.kind === 'customer'
      ? normalizeMobile(session.mobile)
      : verifyRegistrationToken(req.body.registration_token || req.headers['x-registration-token']);
    if (!verifiedMobile) {
      return res.status(401).json({ success: false, error: 'Please verify your mobile number with the OTP first.', reason: 'OTP_REQUIRED' });
    }

    const qr = await prisma.qrCode.findUnique({ where: { qr_token: token } });
    if (!qr) return res.status(404).json({ success: false, error: 'Invalid QR Code' });
    
    // Status check
    if (qr.status === 'ACTIVE' || qr.status === 'ACTIVATED') {
      return res.status(400).json({ success: false, error: 'QR Code is already registered and active' });
    }
    if (qr.status === 'BLOCKED' || qr.status === 'REPLACED' || qr.status === 'EXPIRED') {
      return res.status(400).json({ success: false, error: `Cannot register QR code. Status is ${qr.status}` });
    }

    // 1. Validate Customer Name (at least 3 characters)
    const customerName = String(fullName || name || '').trim();
    if (customerName.length < 3) {
      return res.status(400).json({ success: false, error: 'Full name must be at least 3 letters' });
    }

    // 2. Validate Mobile Number (must be exactly 10 digits)
    const inputMobile = String(rawMobile || phone || '').replace(/[^0-9]/g, '');
    if (!inputMobile || inputMobile.length !== 10) {
      return res.status(400).json({ success: false, error: 'Mobile number must be exactly 10 digits' });
    }
    const mobile = inputMobile;
    if (!isValidIndianMobile(mobile)) {
      return res.status(400).json({ success: false, error: 'Please enter a valid 10-digit mobile number' });
    }
    if (mobile !== verifiedMobile) {
      return res.status(403).json({ success: false, error: 'The mobile number does not match the verified number.' });
    }

    // 3. Validate Vehicle Type (required)
    const cleanVehicleType = String(vehicleType || '').trim();
    if (!cleanVehicleType) {
      return res.status(400).json({ success: false, error: 'Vehicle type is required' });
    }

    // 4. Validate Vehicle Registration Number (Strict: KL00X0000, KL00XX0000, or 24BH1245 patterns)
    if (!registrationNumber || !String(registrationNumber).trim()) {
      return res.status(400).json({ success: false, error: 'Vehicle registration number is required' });
    }
    const cleanPlate = String(registrationNumber).replace(/\s+/g, '').toUpperCase();
    const standardPlateRegex = /^[A-Z]{2}[0-9]{2}[A-Z]{1,2}[0-9]{4}$/;
    const bhPlateRegex = /^[0-9]{2}BH[0-9]{4}[A-Z]{0,2}$/;
    if (!standardPlateRegex.test(cleanPlate) && !bhPlateRegex.test(cleanPlate)) {
      return res.status(400).json({ 
        success: false, 
        error: 'Invalid vehicle number format. Allowed formats: KL00X0000, KL00XX0000, or 24BH1245' 
      });
    }

    // 5. Duplicate Check 1: Check if customer already exists using Mobile Number
    const existingCustomerByMobile = await prisma.customer.findFirst({
      where: { mobile }
    });
    if (existingCustomerByMobile) {
      return res.status(400).json({ 
        success: false, 
        error: 'This mobile number is already exist account was created please connect admin' 
      });
    }

    // 6. Duplicate Check 2: Check if vehicle already exists using Vehicle Registration Number
    const existingVehicleByPlate = await prisma.vehicle.findUnique({
      where: { registration_number: cleanPlate }
    });
    if (existingVehicleByPlate) {
      return res.status(400).json({ 
        success: false, 
        error: 'Vehicle is already registered, please contact admin' 
      });
    }

    return await prisma.$transaction(async (tx) => {
      // 1. Create New Customer
      const customer_code = `CUST-${crypto.randomInt(100000, 1000000)}`;
      const customer = await tx.customer.create({
        data: {
          customer_code,
          full_name: customerName.slice(0, 100),
          mobile,
          email: email && String(email).trim() ? String(email).trim() : null,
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

      // 2. Create Vehicle
      await tx.vehicle.create({
        data: {
          customer_id: customer.id,
          vehicle_type: cleanVehicleType,
          registration_number: cleanPlate,
          make: make || null,
          model: model || null,
          color: color || null,
          status: 'ACTIVE'
        }
      });

      // 3. Create Emergency Contact if provided
      if (emergencyName && emergencyMobile) {
        const cleanEmerMobile = normalizeMobile(String(emergencyMobile));
        if (isValidIndianMobile(cleanEmerMobile) && cleanEmerMobile !== mobile) {
          await tx.emergencyContact.create({
            data: {
              customer_id: customer.id,
              name: String(emergencyName).trim(),
              relationship: emergencyRelationship || 'Relative',
              mobile: cleanEmerMobile,
              is_primary: true
            }
          });
        }
      }

      // 4. Update QR Code & Create Audit
      const now = new Date();
      const expiresAt = new Date(now);
      expiresAt.setFullYear(expiresAt.getFullYear() + 10);

      const updatedQr = await tx.qrCode.update({
        where: { id: qr.id },
        data: {
          customer_id: customer.id,
          status: 'ACTIVE',
          activated_at: now,
          expires_at: expiresAt
        }
      });

      await tx.qrAuditLog.create({
        data: {
          qr_id: qr.id,
          customer_id: customer.id,
          action: "ACTIVATED",
          reason: "Customer self-registration",
          old_status: qr.status,
          new_status: "ACTIVE",
          metadata: JSON.stringify({ expires_at: expiresAt })
        }
      });

      // Generate JWT Session Token
      const tokenStr = signCustomerToken(customer);

      // Automatically prime the latest scan memory for immediate masked calling
      recordRecentScan({
        token: qr.qr_token,
        targetNumber: customer.mobile,
        targetType: 'owner',
        targetName: customer.full_name,
        plateNumber: cleanPlate
      });

      const formatted = formatCustomerResponse(customer);

      return res.status(200).json({ 
        success: true, 
        message: 'Registration successful', 
        token: tokenStr,
        user: formatted,
        customer: formatted,
        data: formatted,
        qr: updatedQr 
      });
    });
  } catch (error: any) {
    console.error('Registration error:', error);
    return res.status(500).json({ success: false, error: 'Internal server error' });
  }
};


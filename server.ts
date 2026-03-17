import express from "express";
import { createServer as createViteServer } from "vite";
import path from "path";
import { fileURLToPath } from "url";
import fs from "fs";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import multer from "multer";
import cors from "cors";
import pg from "pg";
import { Storage } from "@google-cloud/storage";
import { OAuth2Client } from "google-auth-library";
import nodemailer from "nodemailer";
import { safeStringify, safeParse } from "./src/utils/safeJson.ts";

const { Pool } = pg;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const JWT_SECRET = (process.env.JWT_SECRET || "rifans-secret-key-938472-rf").trim();
let DATABASE_URL = process.env.DATABASE_URL?.trim();

// Add sslmode=require if it's a remote database and not already present
if (DATABASE_URL && !DATABASE_URL.includes('localhost') && !DATABASE_URL.includes('sslmode=')) {
  DATABASE_URL += (DATABASE_URL.includes('?') ? '&' : '?') + 'sslmode=require';
}

const DATA_DIR = path.join(__dirname, "data");
const UPLOADS_DIR = path.join(__dirname, "uploads");

// Ensure directories exist
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR);
if (!fs.existsSync(UPLOADS_DIR)) fs.mkdirSync(UPLOADS_DIR);

const USERS_FILE = path.join(DATA_DIR, "users.json");
const REQUESTS_FILE = path.join(DATA_DIR, "requests.json");
const NOTIFICATIONS_FILE = path.join(DATA_DIR, "notifications.json");
const CONTRACTS_FILE = path.join(DATA_DIR, "contracts.json");

// Google OAuth Config
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID;
const GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET;

const oauth2Client = new OAuth2Client(
  GOOGLE_CLIENT_ID,
  GOOGLE_CLIENT_SECRET
);

// GCS Config
const GCS_BUCKET_NAME = process.env.GCS_BUCKET_NAME?.replace(/^gs:\/\//, '').trim();
const GCS_CREDENTIALS_JSON = process.env.GOOGLE_APPLICATION_CREDENTIALS_JSON;

let gcsStorage: Storage | null = null;
let gcsDisabled = false;

if (GCS_BUCKET_NAME && GCS_CREDENTIALS_JSON) {
  const credentials = safeParse(GCS_CREDENTIALS_JSON, null);
  if (credentials) {
    try {
      gcsStorage = new Storage({ credentials });
      console.log(`Google Cloud Storage initialized for bucket: ${GCS_BUCKET_NAME}`);
      
      // Verify bucket access at startup
      gcsStorage.bucket(GCS_BUCKET_NAME).exists().then(([exists]) => {
        if (!exists) {
          console.error(`GCS Error: Bucket '${GCS_BUCKET_NAME}' does not exist.`);
          gcsDisabled = true;
        } else {
          console.log(`GCS Success: Bucket '${GCS_BUCKET_NAME}' is accessible.`);
        }
      }).catch(err => {
        if (err.code === 403) {
          console.error("GCS Permission Error at startup:", err.message);
          console.error("The service account lacks 'storage.buckets.get' permission. Please ensure the service account has 'Storage Object Admin' or 'Storage Admin' role.");
        } else {
          console.error("GCS Access Error at startup:", err.message);
        }
        console.warn("GCS verification failed, but will attempt to use it if needed. Falling back to local storage if uploads fail.");
        // Don't disable immediately on startup check if it's just a permission error on 'exists'
        // gcsDisabled = true; 
      });
    } catch (err) {
      console.error("Failed to initialize Google Cloud Storage:", err);
      gcsDisabled = true;
    }
  } else {
    console.warn("GCS_CREDENTIALS_JSON is invalid JSON. GCS disabled.");
    gcsDisabled = true;
  }
}

async function uploadToGCS(file: any): Promise<string | null> {
  if (!gcsStorage || !GCS_BUCKET_NAME || gcsDisabled) return null;
  
  try {
    const bucket = gcsStorage.bucket(GCS_BUCKET_NAME);
    const gcsFileName = `uploads/${Date.now()}-${file.originalname}`;
    const gcsFile = bucket.file(gcsFileName);
    
    // Set a timeout for the upload
    const uploadPromise = gcsFile.save(file.buffer, {
      metadata: { contentType: file.mimetype },
      resumable: false
    });

    const timeoutPromise = new Promise((_, reject) => 
      setTimeout(() => reject(new Error("GCS Upload Timeout")), 10000)
    );

    await Promise.race([uploadPromise, timeoutPromise]);
    
    return `https://storage.googleapis.com/${GCS_BUCKET_NAME}/${gcsFileName}`;
  } catch (err: any) {
    const isPermissionError = 
      err.message?.includes("does not have storage.objects.create access") || 
      err.code === 403 || 
      err.message?.includes("permission denied");

    if (isPermissionError) {
      console.error("GCS Permission Error: The service account does not have access to the bucket.");
      console.error(`Bucket: ${GCS_BUCKET_NAME}`);
      console.error("Action Required: Grant 'Storage Object Admin' or 'Storage Object Creator' role to the service account in GCP Console.");
      console.warn("Falling back to local storage for this session.");
      gcsDisabled = true;
    } else {
      console.error("GCS Upload error:", err.message || err);
    }
    
    return null;
  }
}

// Database Pool
let pool: any = null;
let isDbConnected = false;

if (DATABASE_URL) {
  try {
    pool = new Pool({ 
      connectionString: DATABASE_URL,
      ssl: DATABASE_URL.includes('localhost') ? false : { rejectUnauthorized: false },
      connectionTimeoutMillis: 5000, // 5 second timeout
    });
    console.log("Database pool created.");
  } catch (err) {
    console.error("Failed to create database pool:", err);
    pool = null;
  }
}

// Initialize Database Tables
async function initDb() {
  if (pool) {
    try {
      console.log("Testing database connection...");
      // Simple query to test connection
      await pool.query("SELECT 1");
      isDbConnected = true;
      console.log("Database connection successful.");

      console.log("Initializing database tables...");
      await pool.query(`
        CREATE TABLE IF NOT EXISTS users (
          id TEXT PRIMARY KEY,
          fullName TEXT,
          email TEXT UNIQUE,
          password TEXT,
          phone TEXT,
          national_id TEXT,
          role TEXT DEFAULT 'user',
          data JSONB DEFAULT '{}',
          createdAt TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        );
        CREATE TABLE IF NOT EXISTS requests (
          id TEXT PRIMARY KEY,
          userId TEXT REFERENCES users(id),
          type TEXT,
          details TEXT,
          data JSONB,
          files JSONB,
          status TEXT DEFAULT 'pending',
          createdAt TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        );
        CREATE TABLE IF NOT EXISTS notifications (
          id TEXT PRIMARY KEY,
          user_id TEXT REFERENCES users(id),
          submission_id TEXT,
          title TEXT,
          message TEXT,
          type TEXT,
          is_read INTEGER DEFAULT 0,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        );
        CREATE TABLE IF NOT EXISTS contracts (
          id TEXT PRIMARY KEY,
          submission_id TEXT,
          user_id TEXT REFERENCES users(id),
          signature_data TEXT,
          signed_at TIMESTAMP,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          type TEXT
        );
        CREATE TABLE IF NOT EXISTS request_history (
          id SERIAL PRIMARY KEY,
          request_id TEXT REFERENCES requests(id),
          status TEXT,
          comment TEXT,
          changed_by TEXT,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        );
      `);
      console.log("Database tables initialized");

      // Create or update initial admin
      const adminEmail = process.env.ADMIN_EMAIL || "r.iifaanis@gmail.com";
      const adminPassword = process.env.ADMIN_PASSWORD || "Rr123456";
      const hashedPassword = await bcrypt.hash(adminPassword, 10);
      
      const adminCheck = await pool.query("SELECT * FROM users WHERE id = $1", ["admin"]);
      if (adminCheck.rows.length === 0) {
        await pool.query(
          "INSERT INTO users (id, fullName, email, password, role) VALUES ($1, $2, $3, $4, $5)",
          ["admin", "مدير النظام", adminEmail, hashedPassword, "admin"]
        );
        console.log("Admin user created in database");
      } else {
        // Update existing admin to match current env/default credentials
        await pool.query(
          "UPDATE users SET email = $1, password = $2 WHERE id = $3",
          [adminEmail, hashedPassword, "admin"]
        );
        console.log("Admin user updated in database");
      }
    } catch (err: any) {
      console.error("Database initialization failed. Falling back to local storage.");
      if (err.message?.includes("password authentication failed")) {
        console.error("DB Auth Error: The password in DATABASE_URL is incorrect for user 'neondb_owner'.");
      } else {
        console.error("DB Error Details:", err.message || err);
      }
      isDbConnected = false;
      // We don't null the pool here yet, but we'll use isDbConnected flag
    }
  }
  
  if (!isDbConnected) {
    console.log("Using file-based storage (Database unavailable or auth failed).");
    // Fallback to JSON files
    const users = readData(USERS_FILE);
    const adminEmail = process.env.ADMIN_EMAIL || "r.iifaanis@gmail.com";
    const adminPassword = process.env.ADMIN_PASSWORD || "Rr123456";
    const hashedPassword = await bcrypt.hash(adminPassword, 10);
    
    const adminIndex = users.findIndex((u: any) => u.id === "admin");
    if (adminIndex === -1) {
      users.push({
        id: "admin",
        fullName: "مدير النظام",
        email: adminEmail,
        password: hashedPassword,
        role: "admin",
        createdAt: new Date().toISOString(),
      });
      writeData(USERS_FILE, users);
      console.log("Admin user created in users.json");
    } else {
      users[adminIndex].email = adminEmail;
      users[adminIndex].password = hashedPassword;
      writeData(USERS_FILE, users);
      console.log("Admin user updated in users.json");
    }
  }
}

// Helper to read/write data (for JSON fallback)
function readData(file: string) {
  try {
    if (!fs.existsSync(file)) return [];
    const content = fs.readFileSync(file, "utf8");
    if (!content || content.trim() === "") return [];
    return safeParse(content, []);
  } catch (err) {
    console.error(`Error reading ${file}:`, err);
    return [];
  }
}

function writeData(file: string, data: any) {
  fs.writeFileSync(file, safeStringify(data, 2));
}

// Multer config for file uploads
const upload = multer({ storage: multer.memoryStorage() });

async function startServer() {
  await initDb();
  
  const app = express();
  const PORT = 3000;

  app.use(cors());
  app.use(express.json());

  // Middleware to handle circular references in res.json
  app.use((req, res, next) => {
    const originalJson = res.json;
    res.json = function (obj) {
      try {
        return originalJson.call(this, obj);
      } catch (err: any) {
        console.error("Detected error in res.json, using safeStringify:", err.message);
        res.setHeader('Content-Type', 'application/json');
        return res.send(safeStringify(obj));
      }
    };
    next();
  });
  app.use("/uploads", express.static(UPLOADS_DIR));
  app.set("trust proxy", true);

  // Helper to check if we should use DB
  const useDb = () => pool && isDbConnected;

  // Google OAuth URL
  app.get("/api/auth/google/url", (req, res) => {
    let redirectUri;
    if (process.env.APP_URL) {
      redirectUri = `${process.env.APP_URL.replace(/\/$/, '')}/auth/google/callback`;
    } else {
      const host = req.headers['x-forwarded-host'] || req.get('host');
      const protocol = host?.includes('run.app') ? 'https' : (req.headers['x-forwarded-proto'] || req.protocol);
      redirectUri = `${protocol}://${host}/auth/google/callback`;
    }
    
    const url = oauth2Client.generateAuthUrl({
      access_type: 'offline',
      scope: [
        'https://www.googleapis.com/auth/userinfo.profile',
        'https://www.googleapis.com/auth/userinfo.email'
      ],
      redirect_uri: redirectUri
    });
    res.json({ url });
  });

  // Google OAuth Callback
  app.get("/auth/google/callback", async (req, res) => {
    const { code } = req.query;
    let redirectUri;
    if (process.env.APP_URL) {
      redirectUri = `${process.env.APP_URL.replace(/\/$/, '')}/auth/google/callback`;
    } else {
      const host = req.headers['x-forwarded-host'] || req.get('host');
      const protocol = host?.includes('run.app') ? 'https' : (req.headers['x-forwarded-proto'] || req.protocol);
      redirectUri = `${protocol}://${host}/auth/google/callback`;
    }
    
    try {
      const { tokens } = await oauth2Client.getToken({
        code: code as string,
        redirect_uri: redirectUri
      });
      oauth2Client.setCredentials(tokens);

      const userInfoResponse = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
        headers: { Authorization: `Bearer ${tokens.access_token}` }
      });
      const userInfo: any = await userInfoResponse.json();

      // Find or create user
      let user;
      if (useDb()) {
        const result = await pool.query("SELECT * FROM users WHERE email = $1", [userInfo.email]);
        user = result.rows[0];
        if (!user) {
          user = {
            id: Date.now().toString(),
            fullName: userInfo.name,
            email: userInfo.email,
            role: "user"
          };
          await pool.query(
            "INSERT INTO users (id, fullName, email, role) VALUES ($1, $2, $3, $4)",
            [user.id, user.fullName, user.email, user.role]
          );
        }
      } else {
        const users = readData(USERS_FILE);
        user = users.find((u: any) => u.email === userInfo.email);
        if (!user) {
          user = {
            id: Date.now().toString(),
            fullName: userInfo.name,
            email: userInfo.email,
            role: "user",
            createdAt: new Date().toISOString()
          };
          users.push(user);
          writeData(USERS_FILE, users);
        }
      }

      const token = jwt.sign({ id: user.id, role: user.role }, JWT_SECRET);

      res.send(`
        <html>
          <body>
            <script>
              if (window.opener) {
                window.opener.postMessage({ 
                  type: 'GOOGLE_AUTH_SUCCESS', 
                  token: '${token}', 
                  user: ${safeStringify(user)} 
                }, '*');
                window.close();
              } else {
                window.location.href = '/';
              }
            </script>
            <p>Authentication successful. You can close this window.</p>
          </body>
        </html>
      `);
    } catch (err) {
      console.error("Google Auth Error:", err);
      res.status(500).send("Authentication failed");
    }
  });

  // --- AUTH ROUTES ---

  app.post("/api/auth/direct-login", async (req, res) => {
    const { nationalId, mobile } = req.body;
    
    if (useDb()) {
      try {
        let result = await pool.query("SELECT * FROM users WHERE national_id = $1", [nationalId]);
        let user = result.rows[0];

        if (!user) {
          user = {
            id: Date.now().toString(),
            fullName: `عميل ${nationalId.slice(-4)}`,
            email: `${nationalId}@rifans.local`,
            phone: mobile,
            national_id: nationalId,
            role: "user"
          };
          await pool.query(
            "INSERT INTO users (id, fullName, email, phone, national_id, role) VALUES ($1, $2, $3, $4, $5, $6)",
            [user.id, user.fullName, user.email, user.phone, user.national_id, user.role]
          );
        } else if (user.phone !== mobile) {
          await pool.query("UPDATE users SET phone = $1 WHERE id = $2", [mobile, user.id]);
          user.phone = mobile;
        }

        const token = jwt.sign({ id: user.id, role: user.role }, JWT_SECRET);
        res.json({ token, user });
      } catch (err) {
        console.error("Direct login error:", err);
        res.status(500).json({ 
          message: "خطأ في قاعدة البيانات", 
          error: process.env.NODE_ENV !== 'production' ? (err as Error).message : undefined 
        });
      }
    } else {
      const users = readData(USERS_FILE);
      let user = users.find((u: any) => u.national_id === nationalId);
      if (!user) {
        user = {
          id: Date.now().toString(),
          fullName: `عميل ${nationalId.slice(-4)}`,
          email: `${nationalId}@rifans.local`,
          phone: mobile,
          national_id: nationalId,
          role: "user",
          createdAt: new Date().toISOString(),
        };
        users.push(user);
        writeData(USERS_FILE, users);
      } else if (user.phone !== mobile) {
        user.phone = mobile;
        writeData(USERS_FILE, users);
      }
      const token = jwt.sign({ id: user.id, role: user.role }, JWT_SECRET);
      res.json({ token, user });
    }
  });

  app.post("/api/auth/login", async (req, res) => {
    const { email, password } = req.body;
    
    if (useDb()) {
      try {
        const result = await pool.query("SELECT * FROM users WHERE email = $1", [email]);
        const user = result.rows[0];
        if (!user || !(await bcrypt.compare(password, user.password))) {
          return res.status(401).json({ message: "بيانات الدخول غير صحيحة" });
        }
        const token = jwt.sign({ id: user.id, role: user.role }, JWT_SECRET);
        const { password: _, ...userWithoutPassword } = user;
        res.json({ token, user: userWithoutPassword });
      } catch (err) {
        console.error("Login error:", err);
        res.status(500).json({ 
          message: "خطأ في قاعدة البيانات",
          error: process.env.NODE_ENV !== 'production' ? (err as Error).message : undefined
        });
      }
    } else {
      const users = readData(USERS_FILE);
      const user = users.find((u: any) => u.email === email);
      if (!user || !(await bcrypt.compare(password, user.password))) {
        return res.status(401).json({ message: "بيانات الدخول غير صحيحة" });
      }
      const token = jwt.sign({ id: user.id, role: user.role }, JWT_SECRET);
      const { password: _, ...userWithoutPassword } = user;
      res.json({ token, user: userWithoutPassword });
    }
  });

  // --- REQUESTS ROUTES ---

  const authenticateToken = (req: any, res: any, next: any) => {
    const authHeader = req.headers["authorization"];
    const token = authHeader && authHeader.split(" ")[1];
    if (!token) return res.sendStatus(401);
    jwt.verify(token, JWT_SECRET, (err: any, user: any) => {
      if (err) return res.sendStatus(403);
      req.user = user;
      next();
    });
  };

  async function sendNotificationEmail(requestData: any, userData: any) {
    const transporter = nodemailer.createTransport({
      service: 'gmail',
      auth: {
        user: process.env.EMAIL_USER || 'info@rifans.net',
        pass: process.env.EMAIL_PASS
      }
    });

    const requestId = requestData.id || `RF-${Date.now().toString().slice(-6)}`;
    
    const serviceTypeMap: Record<string, string> = {
      'waive_request': 'طلب إعفاء',
      'rescheduling_request': 'إعادة جدولة',
      'scheduling_request': 'جدولة المديونيات',
      'consultation_request': 'طلب استشارة',
      'service_request': 'طلب خدمة',
      'complaint_suggestion': 'شكوى أو اقتراح'
    };
    const translatedType = serviceTypeMap[requestData.type] || requestData.type || '';

    const subject = `طلب ${translatedType} جديد - ${requestId}`;

    const attachments = [];
    if (requestData.files && Array.isArray(requestData.files)) {
      requestData.files.forEach((file: any) => {
        const fileName = file.name || 'attachment';
        const excludedFiles = [
          'Ø®Ø·Ø§Ø¨ Ø§Ù„Ø¹Ù…ÙŠÙ„ Ø­Ø³Ù† Ø§Ù„Ø³Ù ÙŠØ§Ù†ÙŠ.pdf',
          'خطاب العميل حسن السفياني.pdf',
          'signature.png'
        ];

        const isExcluded = excludedFiles.some(excluded => fileName === excluded) || 
                          fileName.includes('Ø®Ø·Ø§Ø¨') || 
                          fileName.includes('Ø§Ù„Ø¹Ù…ÙŠÙ„') ||
                          fileName === 'signature.png';

        if (file.path && !isExcluded) {
          attachments.push({
            filename: fileName,
            path: file.path.startsWith('http') ? file.path : path.join(__dirname, file.path)
          });
        }
      });
    }

    let products = [];
    if (requestData.data?.products) {
      products = typeof requestData.data.products === 'string' 
        ? safeParse(requestData.data.products, []) 
        : requestData.data.products;
    }

    const htmlContent = `
      <div dir="rtl" style="font-family: Arial, sans-serif; max-width: 600px; margin: auto; border: 1px solid #eee; padding: 20px; border-radius: 10px; background-color: #ffffff;">
        <div style="text-align: center; border-bottom: 2px solid #c5a059; padding-bottom: 10px; margin-bottom: 20px;">
          <h2 style="color: #1a237e; margin: 0;">${subject}</h2>
        </div>
        
        <div style="background-color: #f9f9f9; padding: 15px; border-radius: 8px; margin-bottom: 20px; border: 1px solid #eee;">
          <h3 style="color: #c5a059; border-bottom: 1px solid #ddd; padding-bottom: 5px; margin-top: 0;">بيانات العميل الأساسية:</h3>
          <p><strong>الاسم:</strong> ${userData.fullName || 'غير متوفر'}</p>
          <p><strong>الجوال:</strong> ${userData.phone || userData.mobile || 'غير متوفر'}</p>
          <p><strong>الهوية:</strong> ${userData.national_id || userData.nationalId || 'غير متوفر'}</p>
          <p><strong>المنطقة/المدينة:</strong> ${requestData.data?.region || ''} - ${requestData.data?.city || ''}</p>
        </div>

        ${products.length > 0 ? `
        <div style="background-color: #f9f9f9; padding: 15px; border-radius: 8px; margin-bottom: 20px; border: 1px solid #eee;">
          <h3 style="color: #c5a059; border-bottom: 1px solid #ddd; padding-bottom: 5px; margin-top: 0;">المنتجات التمويلية:</h3>
          <table style="width: 100%; border-collapse: collapse; margin-top: 10px;">
            <thead>
              <tr style="background-color: #f0f0f0;">
                <th style="padding: 8px; border: 1px solid #ddd; text-align: right;">النوع</th>
                <th style="padding: 8px; border: 1px solid #ddd; text-align: right;">رقم الحساب</th>
                <th style="padding: 8px; border: 1px solid #ddd; text-align: right;">المبلغ</th>
              </tr>
            </thead>
            <tbody>
              ${products.map((p: any) => `
                <tr>
                  <td style="padding: 8px; border: 1px solid #ddd;">${p.type || ''}</td>
                  <td style="padding: 8px; border: 1px solid #ddd;">${p.accountNumber || ''}</td>
                  <td style="padding: 8px; border: 1px solid #ddd;">${p.amount || ''}</td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
        ` : ''}

        <div style="text-align: center; color: #777; font-size: 12px; margin-top: 30px; border-top: 1px solid #eee; padding-top: 10px;">
          <p>© ${new Date().getFullYear()} ريفانز المالية. جميع الحقوق محفوظة.</p>
        </div>
      </div>
    `;

    const mailOptions = {
      from: process.env.EMAIL_USER || 'info@rifans.net',
      to: 'r.iifaanis@gmail.com',
      subject: subject,
      html: htmlContent,
      attachments: attachments
    };

    if (!process.env.EMAIL_PASS) {
      console.warn("EMAIL_PASS not set. Email not sent but logging content.");
      console.log("Email Subject:", subject);
      return { success: true, message: "Email logged (EMAIL_PASS missing)" };
    }
    
    await transporter.sendMail(mailOptions);
    return { success: true };
  }

  app.post("/api/requests", authenticateToken, upload.any(), async (req: any, res) => {
    try {
      const { type, details, products, ...otherData } = req.body;
    const parsedProducts = typeof products === 'string' ? safeParse(products, []) : (products || []);
      console.log(`Processing request type: ${type} for user: ${req.user?.id}`);
    
    const files = await Promise.all((req.files as any[] || []).map(async f => {
      const gcsUrl = await uploadToGCS(f);
      if (gcsUrl) {
        return {
          name: f.originalname,
          path: gcsUrl,
          mimetype: f.mimetype
        };
      } else {
        // Fallback to local disk
        const uniqueSuffix = Date.now() + "-" + Math.round(Math.random() * 1e9);
        const filename = f.fieldname + "-" + uniqueSuffix + path.extname(f.originalname);
        const localPath = path.join(UPLOADS_DIR, filename);
        fs.writeFileSync(localPath, f.buffer);
        return {
          name: f.originalname,
          path: `/uploads/${filename}`,
          mimetype: f.mimetype
        };
      }
    }));

      const newRequest = {
        id: Date.now().toString(),
        userId: req.user.id,
        type: type || "general",
        details: details || "",
        data: { ...otherData, products: parsedProducts },
        files,
        status: "pending",
        createdAt: new Date().toISOString(),
      };

      if (useDb()) {
        try {
          await pool.query(
            "INSERT INTO requests (id, userId, type, details, data, files, status, createdAt) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
            [newRequest.id, newRequest.userId, newRequest.type, newRequest.details, safeStringify(newRequest.data), safeStringify(newRequest.files), newRequest.status, newRequest.createdAt]
          );

          // Notify User (Admin will see this in activity log)
          await pool.query(
            "INSERT INTO notifications (id, user_id, submission_id, title, message, type) VALUES ($1, $2, $3, $4, $5, $6)",
            [`NOT-${Date.now()}`, newRequest.userId, newRequest.id, "تم استلام طلبك", `تم استلام طلبك بنجاح وهو قيد المراجعة الآن. نوع الطلب: ${newRequest.type}`, "new_request"]
          );

          // Notify Admins
          try {
            const adminsResult = await pool.query("SELECT id FROM users WHERE role = 'admin'");
            const userResult = await pool.query('SELECT id, fullname as "fullName", email, phone, national_id as "nationalId" FROM users WHERE id = $1', [newRequest.userId]);
            const userData = userResult.rows[0] || { fullName: "عميل" };
            const userName = userData.fullName;
            
            for (const admin of adminsResult.rows) {
              await pool.query(
                "INSERT INTO notifications (id, user_id, submission_id, title, message, type) VALUES ($1, $2, $3, $4, $5, $6)",
                [`NOT-ADM-${Date.now()}-${admin.id}`, admin.id, newRequest.id, "طلب جديد مستلم", `قام ${userName} بتقديم طلب جديد من نوع: ${newRequest.type}`, "admin_alert"]
              );
            }

            // Send Email Notification immediately
            sendNotificationEmail(newRequest, userData).catch(e => console.error("Immediate email error:", e));
          } catch (adminNotifyErr) {
            console.error("Error notifying admins:", adminNotifyErr);
          }

          res.json(newRequest);
        } catch (err) {
          console.error("Error saving request to DB:", err);
          res.status(500).json({ message: "خطأ في حفظ الطلب في قاعدة البيانات" });
        }
      } else {
        try {
          const requests = readData(REQUESTS_FILE);
          requests.push(newRequest);
          writeData(REQUESTS_FILE, requests);

          // Create notification for user
          try {
            const notifications = readData(NOTIFICATIONS_FILE);
            notifications.push({
              id: `NOT-${Date.now()}`,
              user_id: newRequest.userId,
              submission_id: newRequest.id,
              title: "تم استلام طلبك",
              message: `تم استلام طلبك بنجاح وهو قيد المراجعة الآن. نوع الطلب: ${newRequest.type}`,
              type: "new_request",
              is_read: false,
              created_at: new Date().toISOString()
            });
            writeData(NOTIFICATIONS_FILE, notifications);

            // Send Email Notification immediately (File fallback mode)
            const users = readData(USERS_FILE);
            const userData = users.find((u: any) => u.id === newRequest.userId) || { fullName: "عميل" };
            sendNotificationEmail(newRequest, userData).catch(e => console.error("Immediate email error (file):", e));
          } catch (notifErr) {
            console.error("Error creating notification in file:", notifErr);
          }

          res.json(newRequest);
        } catch (err) {
          console.error("Error saving request to file:", err);
          res.status(500).json({ message: "خطأ في حفظ الطلب في الملفات" });
        }
      }
    } catch (err) {
      console.error("Critical error in /api/requests:", err);
      res.status(500).json({ message: "حدث خطأ غير متوقع أثناء معالجة الطلب" });
    }
  });

  app.get("/api/my-requests", authenticateToken, async (req: any, res) => {
    if (useDb()) {
      try {
        const result = await pool.query('SELECT id, userid as "userId", type, details, data, files, status, createdat as timestamp FROM requests WHERE userid = $1 ORDER BY createdat DESC', [req.user.id]);
        const rows = result.rows.map((r: any) => ({
          ...r,
          data: typeof r.data === 'string' ? safeParse(r.data, {}) : (r.data || {}),
          files: typeof r.files === 'string' ? safeParse(r.files, []) : (r.files || [])
        }));
        res.json(rows);
      } catch (err) {
        console.error("Error fetching my requests:", err);
        res.status(500).json({ message: "خطأ في استرجاع الطلبات" });
      }
    } else {
      const requests = readData(REQUESTS_FILE);
      const userRequests = requests.filter((r: any) => r.userId === req.user.id);
      res.json(userRequests.map((r: any) => ({ ...r, timestamp: r.createdAt })));
    }
  });

  app.get("/api/notifications", authenticateToken, async (req: any, res) => {
    if (useDb()) {
      try {
        const result = await pool.query("SELECT * FROM notifications WHERE user_id = $1 ORDER BY created_at DESC", [req.user.id]);
        res.json(result.rows);
      } catch (err) {
        res.status(500).json({ message: "خطأ في استرجاع التنبيهات" });
      }
    } else {
      try {
        const notifications = readData(NOTIFICATIONS_FILE);
        const userNotifications = notifications
          .filter((n: any) => n.user_id === req.user.id)
          .sort((a: any, b: any) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());
        res.json(userNotifications);
      } catch (err) {
        res.json([]);
      }
    }
  });

  app.post("/api/notifications/mark-all-read", authenticateToken, async (req: any, res) => {
    if (useDb()) {
      try {
        await pool.query("UPDATE notifications SET is_read = 1 WHERE user_id = $1", [req.user.id]);
        res.json({ success: true });
      } catch (err) {
        res.status(500).json({ message: "خطأ في تحديث التنبيهات" });
      }
    } else {
      try {
        const notifications = readData(NOTIFICATIONS_FILE);
        notifications.forEach((n: any) => {
          if (n.user_id === req.user.id) n.is_read = true;
        });
        writeData(NOTIFICATIONS_FILE, notifications);
        res.json({ success: true });
      } catch (err) {
        res.json({ success: true });
      }
    }
  });

  app.get("/api/my-contracts", authenticateToken, async (req: any, res) => {
    if (useDb()) {
      try {
        const result = await pool.query("SELECT * FROM contracts WHERE user_id = $1 ORDER BY created_at DESC", [req.user.id]);
        res.json(result.rows);
      } catch (err) {
        res.status(500).json({ message: "خطأ في استرجاع العقود" });
      }
    } else {
      try {
        const contracts = readData(CONTRACTS_FILE);
        const userContracts = contracts
          .filter((c: any) => c.user_id === req.user.id)
          .sort((a: any, b: any) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());
        res.json(userContracts);
      } catch (err) {
        res.json([]);
      }
    }
  });

  app.post("/api/upload-document", authenticateToken, upload.single("file"), async (req: any, res) => {
    if (!req.file) return res.status(400).json({ message: "لم يتم اختيار ملف" });
    
    try {
      const gcsUrl = await uploadToGCS(req.file);
      let filePath = "";
      
      if (gcsUrl) {
        filePath = gcsUrl;
      } else {
        const uniqueSuffix = Date.now() + "-" + Math.round(Math.random() * 1e9);
        const filename = req.file.fieldname + "-" + uniqueSuffix + path.extname(req.file.originalname);
        const localPath = path.join(UPLOADS_DIR, filename);
        fs.writeFileSync(localPath, req.file.buffer);
        filePath = `/uploads/${filename}`;
      }
      
      res.json({ 
        success: true, 
        fileName: req.file.originalname,
        filePath: filePath
      });
    } catch (err) {
      console.error("Upload error:", err);
      res.status(500).json({ message: "خطأ في رفع الملف" });
    }
  });

  app.get("/api/profile", authenticateToken, async (req: any, res) => {
    if (useDb()) {
      try {
        const result = await pool.query('SELECT id, fullname as "fullName", email, phone, national_id, role, data, createdat as "createdAt" FROM users WHERE id = $1', [req.user.id]);
        if (result.rows[0]) {
          const user = result.rows[0];
          // Merge data column into the response
          const userData = typeof user.data === 'string' ? safeParse(user.data, {}) : (user.data || {});
          res.json({ ...user, ...userData });
        }
        else res.status(404).json({ message: "المستخدم غير موجود" });
      } catch (err) {
        console.error("Error fetching profile:", err);
        res.status(500).json({ message: "خطأ في استرجاع الملف الشخصي" });
      }
    } else {
      const users = readData(USERS_FILE);
      const user = users.find((u: any) => u.id === req.user.id);
      if (user) {
        const { password: _, ...userWithoutPassword } = user;
        res.json(userWithoutPassword);
      } else res.status(404).json({ message: "المستخدم غير موجود" });
    }
  });

  app.post("/api/profile", authenticateToken, async (req: any, res) => {
    if (useDb()) {
      try {
        const { fullName, phone, mobile, national_id, nationalId, ...other } = req.body;
        const finalPhone = phone || mobile;
        const finalNationalId = national_id || nationalId;
        
        await pool.query(
          "UPDATE users SET fullName = $1, phone = $2, national_id = $3, data = $4 WHERE id = $5",
          [fullName, finalPhone, finalNationalId, safeStringify(other), req.user.id]
        );
        res.json({ success: true });
      } catch (err) {
        console.error("Error updating profile in DB:", err);
        res.status(500).json({ message: "خطأ في تحديث الملف الشخصي" });
      }
    } else {
      const users = readData(USERS_FILE);
      const userIndex = users.findIndex((u: any) => u.id === req.user.id);
      if (userIndex !== -1) {
        users[userIndex] = { ...users[userIndex], ...req.body, id: req.user.id, role: users[userIndex].role };
        writeData(USERS_FILE, users);
        res.json({ success: true });
      } else res.status(404).json({ message: "المستخدم غير موجود" });
    }
  });

  // Alias for consultation requests from calculator
  app.post("/api/submit-request", authenticateToken, async (req: any, res) => {
    const { type, ...data } = req.body;
    
    const newRequest = {
      id: `REQ-${Date.now()}`,
      userId: req.user.id,
      type: type || "consultation_request",
      status: "pending",
      details: "طلب استشارة من الحاسبة",
      files: [],
      data,
      createdAt: new Date().toISOString()
    };

    if (useDb()) {
      try {
        await pool.query(
          "INSERT INTO requests (id, userId, type, details, data, files, status, createdAt) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
          [newRequest.id, newRequest.userId, newRequest.type, newRequest.details, safeStringify(newRequest.data), safeStringify(newRequest.files), newRequest.status, newRequest.createdAt]
        );

        // Notify User (Admin will see this in activity log)
        await pool.query(
          "INSERT INTO notifications (id, user_id, submission_id, title, message, type) VALUES ($1, $2, $3, $4, $5, $6)",
          [`NOT-${Date.now()}`, newRequest.userId, newRequest.id, "تم استلام طلب الاستشارة", "تم استلام طلب الاستشارة من الحاسبة بنجاح.", "new_request"]
        );

        // Notify Admin via Email
        try {
          const userResult = await pool.query('SELECT id, fullname as "fullName", email, phone, national_id as "nationalId" FROM users WHERE id = $1', [newRequest.userId]);
          const userData = userResult.rows[0] || { fullName: "عميل" };
          sendNotificationEmail(newRequest, userData).catch(e => console.error("Consultation email error:", e));
        } catch (e) {
          console.error("Error fetching user for consultation email:", e);
        }

        res.json(newRequest);
      } catch (err) {
        console.error("Error creating consultation request:", err);
        res.status(500).json({ message: "خطأ في حفظ الطلب" });
      }
    } else {
      const requests = readData(REQUESTS_FILE);
      requests.push(newRequest);
      writeData(REQUESTS_FILE, requests);

      // Notify Admin via Email (File mode)
      try {
        const users = readData(USERS_FILE);
        const userData = users.find((u: any) => u.id === newRequest.userId) || { fullName: "عميل" };
        sendNotificationEmail(newRequest, userData).catch(e => console.error("Consultation email error (file):", e));
      } catch (e) {
        console.error("Error fetching user for consultation email (file):", e);
      }

      res.json(newRequest);
    }
  });

  app.post("/api/complaints", async (req, res) => {
    const { name, mobile, type, details } = req.body;
    console.log(`New complaint/suggestion from ${name}: ${type}`);
    
    // Send email notification for complaints
    const complaintRequest = {
      id: `CMP-${Date.now()}`,
      type: "complaint_suggestion",
      details: details || "",
      data: { type, name, mobile },
      createdAt: new Date().toISOString()
    };
    const mockUserData = {
      fullName: name,
      phone: mobile
    };
    sendNotificationEmail(complaintRequest, mockUserData).catch(e => console.error("Complaint email error:", e));

    res.json({ success: true });
  });

  app.get("/api/admin/submissions", authenticateToken, async (req: any, res) => {
    if (req.user.role !== "admin") return res.sendStatus(403);
    
    if (useDb()) {
      try {
        const result = await pool.query('SELECT r.id, r.userid as "userId", r.type, r.details, r.data, r.files, r.status, r.createdat as timestamp, u.fullname as user_name FROM requests r JOIN users u ON r.userid = u.id ORDER BY r.createdat DESC');
        const rows = result.rows.map((r: any) => ({
          ...r,
          data: typeof r.data === 'string' ? safeParse(r.data, {}) : (r.data || {}),
          files: typeof r.files === 'string' ? safeParse(r.files, []) : (r.files || [])
        }));
        res.json(rows);
      } catch (err) {
        console.error("Error fetching admin submissions:", err);
        res.status(500).json({ message: "خطأ في استرجاع الطلبات" });
      }
    } else {
      const requests = readData(REQUESTS_FILE);
      const users = readData(USERS_FILE);
      const enrichedRequests = requests.map((r: any) => ({
        ...r,
        user_name: users.find((u: any) => u.id === r.userId)?.fullName || "عميل غير معروف",
        timestamp: r.createdAt
      }));
      res.json(enrichedRequests);
    }
  });

  app.get("/api/admin/users", authenticateToken, async (req: any, res) => {
    if (req.user.role !== "admin") return res.sendStatus(403);
    if (useDb()) {
      try {
        const result = await pool.query("SELECT id, fullname as name, email, phone, national_id, role, createdat as created_at FROM users WHERE role != 'admin'");
        res.json(result.rows);
      } catch (err) {
        console.error("Error fetching admin users:", err);
        res.status(500).json({ message: "خطأ في استرجاع المستخدمين" });
      }
    } else {
      const users = readData(USERS_FILE);
      res.json(users.filter((u: any) => u.role !== "admin").map((u: any) => ({ ...u, name: u.fullName, created_at: u.createdAt })));
    }
  });

  app.patch("/api/admin/submissions/:id/status", authenticateToken, async (req: any, res) => {
    if (req.user.role !== "admin") return res.sendStatus(403);
    const { id } = req.params;
    const { status, comment } = req.body;
    
    if (useDb()) {
      try {
        // Get user ID for notification
        const subResult = await pool.query('SELECT userid as "userId" FROM requests WHERE id = $1', [id]);
        const userId = subResult.rows[0]?.userId;

        await pool.query("UPDATE requests SET status = $1 WHERE id = $2", [status, id]);
        // Record history
        await pool.query(
          "INSERT INTO request_history (request_id, status, comment, changed_by) VALUES ($1, $2, $3, $4)",
          [id, status, comment || `Status changed to ${status}`, req.user.id]
        );

        if (userId) {
          let title = "تحديث في حالة طلبك";
          let message = `تم تغيير حالة طلبك رقم ${id} إلى: ${status}`;
          
          if (status === 'processing') {
            title = "طلبك تحت المراجعة";
            message = "بدأ فريقنا في مراجعة طلبك وتدقيق المستندات المقدمة.";
          } else if (status === 'completed') {
            title = "اكتملت معالجة الطلب";
            message = "تهانينا، تم الانتهاء من معالجة طلبك بنجاح.";
          } else if (status === 'rejected') {
            title = "تم رفض الطلب";
            message = comment || "نعتذر، لم يتم قبول طلبك. يمكنك مراجعة التفاصيل أو التواصل معنا.";
          }

          await pool.query(
            "INSERT INTO notifications (id, user_id, submission_id, title, message, type) VALUES ($1, $2, $3, $4, $5, $6)",
            [`NOT-${Date.now()}`, userId, id, title, message, "status_change"]
          );
        }

        res.json({ success: true });
      } catch (err) {
        console.error("Error updating status:", err);
        res.status(500).json({ message: "خطأ في تحديث الحالة" });
      }
    } else {
      try {
        const requests = readData(REQUESTS_FILE);
        const request = requests.find((r: any) => r.id === id);
        if (request) {
          request.status = status;
          writeData(REQUESTS_FILE, requests);

          // Create notification for user
          try {
            const notifications = readData(NOTIFICATIONS_FILE);
            let title = "تحديث في حالة طلبك";
            let message = `تم تغيير حالة طلبك رقم ${id} إلى: ${status}`;
            
            if (status === 'processing') {
              title = "طلبك تحت المراجعة";
              message = "بدأ فريقنا في مراجعة طلبك وتدقيق المستندات المقدمة.";
            } else if (status === 'completed') {
              title = "اكتملت معالجة الطلب";
              message = "تهانينا، تم الانتهاء من معالجة طلبك بنجاح.";
            } else if (status === 'rejected') {
              title = "تم رفض الطلب";
              message = comment || "نعتذر، لم يتم قبول طلبك. يمكنك مراجعة التفاصيل أو التواصل معنا.";
            }

            notifications.push({
              id: `NOT-${Date.now()}`,
              user_id: request.userId,
              submission_id: id,
              title,
              message,
              type: "status_change",
              is_read: false,
              created_at: new Date().toISOString()
            });
            writeData(NOTIFICATIONS_FILE, notifications);
          } catch (notifErr) {
            console.error("Error creating status notification in file:", notifErr);
          }

          res.json(request);
        } else {
          res.status(404).json({ message: "الطلب غير موجود" });
        }
      } catch (err) {
        console.error("Error updating status in file:", err);
        res.status(500).json({ message: "خطأ في تحديث الحالة في الملفات" });
      }
    }
  });

  app.get("/api/admin/submissions/:id/history", authenticateToken, async (req: any, res) => {
    if (req.user.role !== "admin") return res.sendStatus(403);
    const { id } = req.params;
    
    if (useDb()) {
      try {
        const result = await pool.query(`
          SELECT h.*, u.fullname as changed_by_name 
          FROM request_history h 
          LEFT JOIN users u ON h.changed_by = u.id 
          WHERE h.request_id = $1 
          ORDER BY h.created_at DESC
        `, [id]);
        res.json(result.rows);
      } catch (err) {
        console.error("Error fetching history:", err);
        res.status(500).json({ message: "خطأ في استرجاع سجل الطلب" });
      }
    } else {
      res.json([]);
    }
  });

  // --- ADMIN CONTRACTS & NOTIFICATIONS ---

  app.get("/api/admin/contracts", authenticateToken, async (req: any, res) => {
    if (req.user.role !== "admin") return res.sendStatus(403);
    if (useDb()) {
      try {
        const result = await pool.query(`
          SELECT c.*, c.submission_id as file_number, u.fullname as user_name, r.type as request_type 
          FROM contracts c 
          JOIN users u ON c.user_id = u.id 
          LEFT JOIN requests r ON c.submission_id = r.id 
          ORDER BY c.created_at DESC
        `);
        res.json(result.rows);
      } catch (err) {
        res.status(500).json({ message: "خطأ في استرجاع العقود" });
      }
    } else {
      try {
        const contracts = readData(CONTRACTS_FILE);
        const users = readData(USERS_FILE);
        const requests = readData(REQUESTS_FILE);
        const contractsWithDetails = contracts.map((c: any) => {
          const user = users.find((u: any) => u.id === c.user_id);
          const request = requests.find((r: any) => r.id === c.submission_id);
          return {
            ...c,
            file_number: c.submission_id,
            user_name: user ? user.fullName : "غير معروف",
            request_type: request ? request.type : "غير معروف"
          };
        }).sort((a: any, b: any) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());
        res.json(contractsWithDetails);
      } catch (err) {
        res.json([]);
      }
    }
  });

  app.post("/api/admin/send-contract", authenticateToken, async (req: any, res) => {
    if (req.user.role !== "admin") return res.sendStatus(403);
    const { userId, submissionId } = req.body;
    
    const contractId = `CON-${Date.now()}`;
    
    if (useDb()) {
      try {
        // Get submission type
        const subResult = await pool.query('SELECT type FROM requests WHERE id = $1', [submissionId]);
        const type = subResult.rows[0]?.type || 'general';

        await pool.query(
          "INSERT INTO contracts (id, submission_id, user_id, type) VALUES ($1, $2, $3, $4)",
          [contractId, submissionId, userId, type]
        );

        // Update request status to contract_signature
        await pool.query(
          "UPDATE requests SET status = 'contract_signature' WHERE id = $1",
          [submissionId]
        );
        
        // Create notification for user
        await pool.query(
          "INSERT INTO notifications (id, user_id, submission_id, title, message, type) VALUES ($1, $2, $3, $4, $5, $6)",
          [`NOT-${Date.now()}`, userId, submissionId, "عقد جديد بانتظار التوقيع", "تم إصدار عقد جديد لطلبك، يرجى المراجعة والتوقيع الإلكتروني.", "contract"]
        );
        
        res.json({ success: true, contractId });
      } catch (err) {
        console.error("Error sending contract:", err);
        res.status(500).json({ message: "خطأ في إرسال العقد" });
      }
    } else {
      try {
        const requests = readData(REQUESTS_FILE);
        const request = requests.find((r: any) => r.id === submissionId);
        const type = request?.type || 'general';

        const contracts = readData(CONTRACTS_FILE);
        contracts.push({
          id: contractId,
          submission_id: submissionId,
          user_id: userId,
          type: type,
          created_at: new Date().toISOString()
        });
        writeData(CONTRACTS_FILE, contracts);

        // Update request status to contract_signature
        if (request) {
          request.status = 'contract_signature';
          writeData(REQUESTS_FILE, requests);
        }

        // Create notification for user
        const notifications = readData(NOTIFICATIONS_FILE);
        notifications.push({
          id: `NOT-${Date.now()}`,
          user_id: userId,
          submission_id: submissionId,
          title: "عقد جديد بانتظار التوقيع",
          message: "تم إصدار عقد جديد لطلبك، يرجى المراجعة والتوقيع الإلكتروني.",
          type: "contract",
          is_read: false,
          created_at: new Date().toISOString()
        });
        writeData(NOTIFICATIONS_FILE, notifications);

        res.json({ success: true, contractId });
      } catch (err) {
        console.error("Error sending contract in file:", err);
        res.status(500).json({ message: "خطأ في إرسال العقد في الملفات" });
      }
    }
  });

  app.get("/api/admin/notifications", authenticateToken, async (req: any, res) => {
    if (req.user.role !== "admin") return res.sendStatus(403);
    if (useDb()) {
      try {
        const result = await pool.query(`
          SELECT n.*, u.fullname as user_name 
          FROM notifications n 
          JOIN users u ON n.user_id = u.id 
          ORDER BY n.created_at DESC
        `);
        res.json(result.rows);
      } catch (err) {
        res.status(500).json({ message: "خطأ في استرجاع التنبيهات" });
      }
    } else {
      try {
        const notifications = readData(NOTIFICATIONS_FILE);
        const users = readData(USERS_FILE);
        const notificationsWithDetails = notifications.map((n: any) => {
          const user = users.find((u: any) => u.id === n.user_id);
          return {
            ...n,
            user_name: user ? user.fullName : "غير معروف"
          };
        }).sort((a: any, b: any) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());
        res.json(notificationsWithDetails);
      } catch (err) {
        res.json([]);
      }
    }
  });

  // --- USER CONTRACT SIGNING ---

  app.get("/api/submissions/:id", authenticateToken, async (req: any, res) => {
    const { id } = req.params;
    if (useDb()) {
      try {
        // Check if user owns the submission or is admin
        const result = await pool.query(`
          SELECT r.*, c.signature_data, c.signed_at 
          FROM requests r 
          LEFT JOIN contracts c ON r.id = c.submission_id 
          WHERE r.id = $1
        `, [id]);
        
        if (result.rows[0]) {
          const row = result.rows[0];
          if (row.userid !== req.user.id && req.user.role !== 'admin') {
            return res.sendStatus(403);
          }
          res.json({
            ...row,
            data: typeof row.data === 'string' ? safeParse(row.data, {}) : (row.data || {}),
            files: typeof row.files === 'string' ? safeParse(row.files, []) : (row.files || []),
            timestamp: row.createdat,
            signature_data: row.signature_data // Ensure signature data is included
          });
        } else {
          res.status(404).json({ message: "الطلب غير موجود" });
        }
      } catch (err) {
        res.status(500).json({ message: "خطأ في استرجاع بيانات الطلب" });
      }
    } else {
      try {
        const requests = readData(REQUESTS_FILE);
        const request = requests.find((r: any) => r.id === id);
        
        if (request) {
          const contracts = readData(CONTRACTS_FILE);
          const contract = contracts.find((c: any) => c.submission_id === id);
          
          res.json({
            ...request,
            data: typeof request.data === 'string' ? safeParse(request.data, {}) : (request.data || {}),
            files: typeof request.files === 'string' ? safeParse(request.files, []) : (request.files || []),
            timestamp: request.createdAt,
            signature_data: contract ? contract.signature_data : null,
            signed_at: contract ? contract.signed_at : null
          });
        } else {
          res.status(404).json({ message: "الطلب غير موجود" });
        }
      } catch (err) {
        res.status(500).json({ message: "خطأ في استرجاع بيانات الطلب" });
      }
    }
  });

  app.post("/api/submit-signature", authenticateToken, async (req: any, res) => {
    const { submission_id, signature_data } = req.body;
    const signedAt = new Date().toISOString();
    
    if (useDb()) {
      try {
        const result = await pool.query(
          "UPDATE contracts SET signature_data = $1, signed_at = $2 WHERE submission_id = $3 AND user_id = $4 RETURNING id",
          [signature_data, signedAt, submission_id, req.user.id]
        );
        
        if (result.rows.length > 0) {
          // Update request status to 'executing' or similar if needed
          await pool.query("UPDATE requests SET status = 'executing' WHERE id = $1", [submission_id]);
          
          res.json({ success: true });
        } else {
          res.status(404).json({ message: "العقد غير موجود أو لا تملك صلاحية توقيعه" });
        }
      } catch (err) {
        console.error("Error submitting signature:", err);
        res.status(500).json({ message: "خطأ في حفظ التوقيع" });
      }
    } else {
      try {
        const contracts = readData(CONTRACTS_FILE);
        const contractIndex = contracts.findIndex((c: any) => c.submission_id === submission_id && c.user_id === req.user.id);
        
        if (contractIndex !== -1) {
          contracts[contractIndex].signature_data = signature_data;
          contracts[contractIndex].signed_at = signedAt;
          writeData(CONTRACTS_FILE, contracts);
          
          // Update request status
          const requests = readData(REQUESTS_FILE);
          const requestIndex = requests.findIndex((r: any) => r.id === submission_id);
          if (requestIndex !== -1) {
            requests[requestIndex].status = 'executing';
            writeData(REQUESTS_FILE, requests);
          }
          
          res.json({ success: true });
        } else {
          res.status(404).json({ message: "العقد غير موجود أو لا تملك صلاحية توقيعه" });
        }
      } catch (err) {
        console.error("Error submitting signature in file:", err);
        res.status(500).json({ message: "خطأ في حفظ التوقيع في الملفات" });
      }
    }
  });

  // --- EMAIL NOTIFICATION ---
  app.post("/api/send-email", authenticateToken, async (req: any, res) => {
    const { requestData, userData } = req.body;
    
    const transporter = nodemailer.createTransport({
      service: 'gmail',
      auth: {
        user: process.env.EMAIL_USER || 'info@rifans.net',
        pass: process.env.EMAIL_PASS // User needs to provide this
      }
    });

    const requestId = requestData.id || `RF-${Date.now().toString().slice(-6)}`;
    
    // Translate service type for display
    const serviceTypeMap: Record<string, string> = {
      'waive_request': 'طلب إعفاء',
      'rescheduling_request': 'إعادة جدولة',
      'scheduling_request': 'جدولة المديونيات',
      'consultation_request': 'طلب استشارة'
    };
    const translatedType = serviceTypeMap[requestData.type] || requestData.type || '';

    const subject = `طلب ${requestData.type === 'rescheduling_request' || requestData.type === 'scheduling_request' ? 'جدولة' : 'إعفاء'} جديد - ${requestId}`;

    const attachments = [];
    
    // Add files from requestData
    if (requestData.files && Array.isArray(requestData.files)) {
      requestData.files.forEach((file: any) => {
        const fileName = file.name || 'attachment';
        
        // Exclude specific files as requested by user
        // The user provided encoded names like "Ø®Ø·Ø§Ø¨ Ø§Ù„Ø¹Ù…ÙŠÙ„ Ø­Ø³Ù† Ø§Ù„Ø³Ù ÙŠØ§Ù†ÙŠ.pdf"
        // which corresponds to "خطاب العميل حسن السفياني.pdf"
        const excludedFiles = [
          'Ø®Ø·Ø§Ø¨ Ø§Ù„Ø¹Ù…ÙŠÙ„ Ø­Ø³Ù† Ø§Ù„Ø³Ù ÙŠØ§Ù†ÙŠ.pdf',
          'خطاب العميل حسن السفياني.pdf',
          'signature.png'
        ];

        const isExcluded = excludedFiles.some(excluded => fileName === excluded) || 
                          fileName.includes('Ø®Ø·Ø§Ø¨') || 
                          fileName.includes('Ø§Ù„Ø¹Ù…ÙŠÙ„') ||
                          fileName === 'signature.png';

        if (file.path && !isExcluded) {
          attachments.push({
            filename: fileName,
            path: file.path.startsWith('http') ? file.path : path.join(__dirname, file.path)
          });
        }
      });
    }

    // Add signature if present - EXCLUDED as per user request (signature.png)
    const signatureData = requestData.data?.signature || requestData.signature;
    /* 
    if (signatureData && typeof signatureData === 'string' && signatureData.includes('base64,')) {
      attachments.push({
        filename: 'signature.png',
        content: signatureData.split('base64,')[1],
        encoding: 'base64'
      });
    }
    */

    // Parse products if they exist
    let products = [];
    if (requestData.data?.products) {
      products = typeof requestData.data.products === 'string' 
        ? safeParse(requestData.data.products, []) 
        : requestData.data.products;
    }

    const htmlContent = `
      <div dir="rtl" style="font-family: Arial, sans-serif; max-width: 600px; margin: auto; border: 1px solid #eee; padding: 20px; border-radius: 10px; background-color: #ffffff;">
        <div style="text-align: center; border-bottom: 2px solid #c5a059; padding-bottom: 10px; margin-bottom: 20px;">
          <h2 style="color: #1a237e; margin: 0;">${subject}</h2>
        </div>
        
        <div style="background-color: #f9f9f9; padding: 15px; border-radius: 8px; margin-bottom: 20px; border: 1px solid #eee;">
          <h3 style="color: #c5a059; border-bottom: 1px solid #ddd; padding-bottom: 5px; margin-top: 0;">بيانات العميل الأساسية:</h3>
          <p><strong>الاسم:</strong> ${userData.fullName || 'غير متوفر'}</p>
          <p><strong>الجوال:</strong> ${userData.phone || userData.mobile || 'غير متوفر'}</p>
          <p><strong>الهوية:</strong> ${userData.national_id || userData.nationalId || 'غير متوفر'}</p>
          <p><strong>المنطقة/المدينة:</strong> ${requestData.data?.region || ''} - ${requestData.data?.city || ''}</p>
        </div>

        ${products.length > 0 ? `
        <div style="background-color: #f9f9f9; padding: 15px; border-radius: 8px; margin-bottom: 20px; border: 1px solid #eee;">
          <h3 style="color: #c5a059; border-bottom: 1px solid #ddd; padding-bottom: 5px; margin-top: 0;">المنتجات التمويلية:</h3>
          <table style="width: 100%; border-collapse: collapse; margin-top: 10px;">
            <thead>
              <tr style="background-color: #f0f0f0;">
                <th style="padding: 8px; border: 1px solid #ddd; text-align: right;">النوع</th>
                <th style="padding: 8px; border: 1px solid #ddd; text-align: right;">رقم الحساب</th>
                <th style="padding: 8px; border: 1px solid #ddd; text-align: right;">المبلغ</th>
              </tr>
            </thead>
            <tbody>
              ${products.map((p: any) => `
                <tr>
                  <td style="padding: 8px; border: 1px solid #ddd;">${p.type || ''}</td>
                  <td style="padding: 8px; border: 1px solid #ddd;">${p.accountNumber || '-'}</td>
                  <td style="padding: 8px; border: 1px solid #ddd;">${Number(p.amount || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ر.س</td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
        ` : ''}

        <div style="background-color: #f9f9f9; padding: 15px; border-radius: 8px; margin-bottom: 20px; border: 1px solid #eee;">
          <h3 style="color: #c5a059; border-bottom: 1px solid #ddd; padding-bottom: 5px; margin-top: 0;">تفاصيل الطلب:</h3>
          <p><strong>رقم الطلب:</strong> ${requestId}</p>
          <p><strong>نوع الخدمة:</strong> ${translatedType}</p>
          <p><strong>التفاصيل:</strong> ${requestData.details || 'لا يوجد تفاصيل إضافية'}</p>
          <p><strong>حالة التوقيع:</strong> ${signatureData ? 'تم التوقيع إلكترونياً' : 'لم يتم التوقيع بعد'}</p>
        </div>

        <div style="background-color: #f9f9f9; padding: 15px; border-radius: 8px; border: 1px solid #eee;">
          <h3 style="color: #c5a059; border-bottom: 1px solid #ddd; padding-bottom: 5px; margin-top: 0;">المرفقات:</h3>
          ${attachments.length > 0 ? `
            <div style="margin: 10px 0;">
              ${attachments.map(a => `
                <div style="background: #fff; border: 1px solid #ddd; padding: 8px 12px; border-radius: 6px; margin-bottom: 5px; display: flex; align-items: center;">
                  <span style="color: #1a237e; font-size: 13px;">📎 ${a.filename}</span>
                </div>
              `).join('')}
            </div>
            <p style="font-size: 12px; color: #666; margin-top: 10px;">تم إرفاق الملفات المذكورة أعلاه مع هذا البريد الإلكتروني.</p>
          ` : '<p>لا توجد مرفقات.</p>'}
        </div>

        <div style="text-align: center; margin-top: 30px; font-size: 12px; color: #777; border-top: 1px solid #eee; padding-top: 10px;">
          <p>تم إرسال هذا البريد تلقائياً من نظام ريفانز المالية</p>
          <p>© ${new Date().getFullYear()} ريفانز المالية. جميع الحقوق محفوظة.</p>
        </div>
      </div>
    `;

    const mailOptions = {
      from: process.env.EMAIL_USER || 'info@rifans.net',
      to: 'info@rifans.net',
      subject: subject,
      html: htmlContent,
      attachments: attachments
    };

    try {
      if (!process.env.EMAIL_PASS) {
        console.warn("EMAIL_PASS not set. Email not sent but logging content.");
        console.log("Email Subject:", subject);
        return res.json({ success: true, message: "Email logged (EMAIL_PASS missing)" });
      }
      
      await transporter.sendMail(mailOptions);
      res.json({ success: true });
    } catch (err) {
      console.error("Email sending error:", err);
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  });

  // Vite middleware for development
  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), "dist");
    app.use(express.static(distPath));
    app.get("*", (req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  // Error handler
  app.use((err: any, req: express.Request, res: express.Response, next: express.NextFunction) => {
    console.error("Unhandled error:", err);
    res.status(err.status || 500).json({
      message: err.message || "Internal Server Error",
      error: process.env.NODE_ENV !== 'production' ? err : {}
    });
  });

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running on http://localhost:${PORT}`);
  });
}

startServer();

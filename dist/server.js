"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const express_1 = __importDefault(require("express"));
const promise_1 = __importDefault(require("mysql2/promise"));
const cors_1 = __importDefault(require("cors"));
const crypto_1 = __importDefault(require("crypto"));

const app = (0, express_1.default)();
app.use((0, cors_1.default)());
app.use(express_1.default.json());

app.use((req, res, next) => {
    console.log(`📥 ${req.method} ${req.path}`);
    next();
});

const dbConfig = {
    host: "localhost",
    user: "root",
    password: "123456",
    database: "DalatShop",
};

let pool;
const tokenToUserId = {};

function createToken() {
    return crypto_1.default.randomUUID();
}

function mapUser(row, token) {
    return {
        id: row.id,
        email: row.email,
        name: row.name ?? row.username ?? null,
        username: row.username ?? row.name ?? null,
        phone: row.phone ?? null,
        address: row.address ?? null,
        role: row.role ?? 'user',
        token,
    };
}

async function authMiddleware(req, res, next) {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
        return res.status(401).json({ message: 'Token không hợp lệ' });
    }
    const token = authHeader.substring(7);

    let userId = tokenToUserId[token];

    if (!userId) {
        try {
            const [rows] = await pool.query(
                'SELECT id FROM users WHERE session_token = ?', [token]
            );
            if (rows[0]) {
                userId = rows[0].id;
                tokenToUserId[token] = userId;
            }
        } catch (e) {
            console.error('authMiddleware DB error:', e);
        }
    }

    if (!userId) {
        console.error('❌ authMiddleware: Token not found:', token.substring(0, 20) + '...');
        return res.status(401).json({ message: 'Token không hợp lệ hoặc hết hạn' });
    }

    req.userId = userId;
    req.token = token;
    next();
}

async function adminMiddleware(req, res, next) {
    try {
        if (!req.userId) return res.status(400).json({ message: 'Lỗi: Không có userId' });
        const [rows] = await pool.query('SELECT id, email, role FROM users WHERE id = ?', [req.userId]);
        const user = rows[0];
        if (!user || user.role !== 'admin') {
            return res.status(403).json({ message: 'Không có quyền admin.' });
        }
        next();
    } catch (err) {
        res.status(500).json({ message: 'Lỗi server: ' + String(err) });
    }
}

const VIP_TIERS = [
    { key: 'silver',   label: 'Silver',   minSpending: 5_000_000,  discountPercent: 5,  pointsMultiplier: 2 },
    { key: 'gold',     label: 'Gold',     minSpending: 10_000_000, discountPercent: 10, pointsMultiplier: 3 },
    { key: 'platinum', label: 'Platinum', minSpending: 20_000_000, discountPercent: 15, pointsMultiplier: 5 },
];

function calcVipTier(totalSpending) {
    for (let i = VIP_TIERS.length - 1; i >= 0; i--) {
        if (totalSpending >= VIP_TIERS[i].minSpending) return VIP_TIERS[i].key;
    }
    return null;
}

async function updateVipOnDelivered(orderId) {
    try {
        const [orders] = await pool.query(
            'SELECT userId, totalAmount FROM orders WHERE id = ?', [orderId]
        );
        if (!orders.length) return;

        const { userId, totalAmount } = orders[0];
        const amount = totalAmount ?? 0;

        const now = new Date();
        const quarter = Math.ceil((now.getMonth() + 1) / 3);
        const quarterKey = `${now.getFullYear()}-Q${quarter}`;

        const [users] = await pool.query(
            'SELECT vipTier, quarterlySpending, rewardPoints, vipQuarterKey FROM users WHERE id = ?',
            [userId]
        );
        if (!users.length) return;
        const user = users[0];

        const prevQuarterKey = user.vipQuarterKey;
        const baseSpending = prevQuarterKey === quarterKey ? (user.quarterlySpending ?? 0) : 0;
        const newQuarterlySpending = baseSpending + amount;

        const newTier = calcVipTier(newQuarterlySpending);

        const tierConfig = VIP_TIERS.find(t => t.key === newTier);
        const multiplier = tierConfig?.pointsMultiplier ?? 1;
        const pointsEarned = Math.floor(amount / 1000) * multiplier;
        const newPoints = (user.rewardPoints ?? 0) + pointsEarned;

        await pool.query(
            `UPDATE users
             SET quarterlySpending = ?,
                 rewardPoints      = ?,
                 vipTier           = ?,
                 vipQuarterKey     = ?,
                 vipTierUpdatedAt  = NOW()
             WHERE id = ?`,
            [newQuarterlySpending, newPoints, newTier, quarterKey, userId]
        );

        console.log(`✅ VIP updated for user ${userId}: tier=${newTier}, spending=${newQuarterlySpending}, points=${newPoints} (+${pointsEarned})`);
    } catch (err) {
        console.error('❌ updateVipOnDelivered error:', err);
    }
}

async function startServer() {
    try {
        pool = await promise_1.default.createPool(dbConfig);
        console.log("✅ Kết nối MySQL thành công!");

        const migrations = [
            "ALTER TABLE users ADD COLUMN role VARCHAR(50) DEFAULT 'user'",
            "ALTER TABLE users ADD COLUMN banned TINYINT(1) DEFAULT 0",
            "ALTER TABLE users ADD COLUMN session_token VARCHAR(255) NULL",
            "ALTER TABLE users ADD COLUMN vipTier VARCHAR(50) NULL",
            "ALTER TABLE users ADD COLUMN quarterlySpending BIGINT DEFAULT 0",
            "ALTER TABLE users ADD COLUMN rewardPoints BIGINT DEFAULT 0",
            "ALTER TABLE users ADD COLUMN vipQuarterKey VARCHAR(20) NULL",
            "ALTER TABLE users ADD COLUMN vipTierUpdatedAt DATETIME NULL",
            "ALTER TABLE users ADD COLUMN address VARCHAR(500) NULL",
        ];
        for (const sql of migrations) {
            try { await pool.query(sql); } catch {}
        }

        const inventoryMigrations = [
            "ALTER TABLE Products ADD COLUMN stock INT DEFAULT 0",
            "ALTER TABLE Products ADD COLUMN unit VARCHAR(20) DEFAULT 'kg'",

            `CREATE TABLE IF NOT EXISTS inventory_logs (
                id           INT AUTO_INCREMENT PRIMARY KEY,
                productId    INT NOT NULL,
                productName  VARCHAR(255),
                type         ENUM('import','export','flashsale') NOT NULL,
                quantity     INT NOT NULL,
                note         VARCHAR(500),
                supplier     VARCHAR(255),
                receiver     VARCHAR(255),
                price        BIGINT DEFAULT 0,
                createdBy    INT,
                createdAt    DATETIME DEFAULT NOW(),
                FOREIGN KEY (productId) REFERENCES Products(id) ON DELETE CASCADE
            )`,

            `CREATE TABLE IF NOT EXISTS inventory_flashsale (
                id           INT AUTO_INCREMENT PRIMARY KEY,
                productId    INT NOT NULL UNIQUE,
                discountPct  INT DEFAULT 20,
                isActive     TINYINT(1) DEFAULT 0,
                activatedAt  DATETIME NULL,
                createdAt    DATETIME DEFAULT NOW(),
                FOREIGN KEY (productId) REFERENCES Products(id) ON DELETE CASCADE
            )`,
        ];

        for (const sql of inventoryMigrations) {
            try { await pool.query(sql); } catch (e) {
                if (!String(e).includes('Duplicate') && !String(e).includes('already exists')) {
                    console.warn('Migration warn:', String(e).substring(0, 80));
                }
            }
        }

        // ── AUTH ─────────────────────────────────────────────────

        // ✅ FIX: thêm address vào SELECT
        app.get('/auth/me', authMiddleware, async (req, res) => {
            try {
                const [rows] = await pool.query(
                    'SELECT id, email, name, username, phone, address, role, banned FROM users WHERE id = ?',
                    [req.userId]
                );
                const user = rows[0];
                if (!user) return res.status(404).json({ message: 'User not found' });
                res.json({ user: { ...user, banned: !!user.banned }, token: req.token });
            } catch (err) {
                res.status(500).json({ message: 'Lỗi server: ' + String(err) });
            }
        });

        app.post("/auth/login", async (req, res) => {
            try {
                const { email, password } = req.body;
                const [rows] = await pool.query(
                    "SELECT * FROM users WHERE email = ? AND password = ?", [email, password]
                );
                if (!Array.isArray(rows) || rows.length === 0) {
                    return res.status(401).json({ message: "Sai email hoặc mật khẩu" });
                }
                const token = createToken();
                const user = rows[0];
                tokenToUserId[token] = user.id;
                await pool.query('UPDATE users SET session_token = ? WHERE id = ?', [token, user.id]);
                res.json({ message: "Đăng nhập thành công", token, user: mapUser(user, token) });
            } catch (err) {
                res.status(500).json({ message: "Lỗi server" });
            }
        });

        app.post("/auth/register", async (req, res) => {
            try {
                const { name, email, phone, password } = req.body;
                const [exist] = await pool.query("SELECT id FROM users WHERE email = ?", [email]);
                if (Array.isArray(exist) && exist.length > 0) {
                    return res.status(400).json({ message: "Email đã tồn tại" });
                }
                await pool.query(
                    "INSERT INTO users (name, email, phone, password, role) VALUES (?, ?, ?, ?, ?)",
                    [name, email, phone ?? "", password, "user"]
                );
                const [rows] = await pool.query("SELECT * FROM users WHERE email = ?", [email]);
                const token = createToken();
                const user = rows[0];
                tokenToUserId[token] = user.id;
                await pool.query('UPDATE users SET session_token = ? WHERE id = ?', [token, user.id]);
                res.json({ message: "Đăng ký thành công", token, user: mapUser(user, token) });
            } catch (err) {
                res.status(500).json({ message: "Lỗi server" });
            }
        });

        app.post("/auth/logout", authMiddleware, async (req, res) => {
            try {
                const token = req.token;
                if (token) {
                    delete tokenToUserId[token];
                    await pool.query('UPDATE users SET session_token = NULL WHERE id = ?', [req.userId]);
                }
                res.json({ message: "Đăng xuất thành công" });
            } catch (err) {
                res.status(500).json({ message: "Lỗi server" });
            }
        });

        // ✅ FIX: trả về user sau khi update, dùng userId từ token (không dùng email từ body)
        app.put("/auth/update-profile", authMiddleware, async (req, res) => {
            try {
                const { username, address, phone } = req.body;
                await pool.query(
                    `UPDATE users SET username = ?, address = ?, phone = ? WHERE id = ?`,
                    [username ?? null, address ?? null, phone ?? null, req.userId]
                );
                const [rows] = await pool.query(
                    'SELECT id, email, name, username, phone, address, role FROM users WHERE id = ?',
                    [req.userId]
                );
                res.json({ message: "Cập nhật thành công", user: rows[0] });
            } catch (err) {
                res.status(500).json({ message: "Lỗi update profile" });
            }
        });

        app.put("/auth/change-password", authMiddleware, async (req, res) => {
            try {
                const { currentPassword, newPassword } = req.body;
                if (!currentPassword || !newPassword) {
                    return res.status(400).json({ message: "Thiếu thông tin mật khẩu" });
                }
                if (newPassword.length < 6) {
                    return res.status(400).json({ message: "Mật khẩu mới phải có ít nhất 6 ký tự" });
                }
                const [rows] = await pool.query(
                    "SELECT password FROM users WHERE id = ?", [req.userId]
                );
                if (!rows[0]) return res.status(404).json({ message: "Không tìm thấy người dùng" });
                if (rows[0].password !== currentPassword) {
                    return res.status(400).json({ message: "Mật khẩu hiện tại không đúng" });
                }
                await pool.query(
                    "UPDATE users SET password = ? WHERE id = ?", [newPassword, req.userId]
                );
                res.json({ message: "Đổi mật khẩu thành công" });
            } catch (err) {
                res.status(500).json({ message: "Lỗi server: " + String(err) });
            }
        });

        // ── USERS ────────────────────────────────────────────────

        app.get("/user/:email", async (req, res) => {
            try {
                const [rows] = await pool.query("SELECT * FROM users WHERE email = ?", [req.params.email]);
                if (!rows[0]) return res.status(404).json({ message: "Không tìm thấy user" });
                res.json(rows[0]);
            } catch (err) {
                res.status(500).json({ message: "Lỗi server" });
            }
        });

        // ── PRODUCTS ─────────────────────────────────────────────

        app.get("/products/flashsale", async (req, res) => {
            const [rows] = await pool.query("SELECT * FROM Products WHERE isFlashSale = 1 ORDER BY RAND()");
            res.json(rows);
        });

        app.get("/products/cat/:cat", async (req, res) => {
            const [rows] = await pool.query("SELECT * FROM Products WHERE cat = ?", [req.params.cat]);
            res.json(rows);
        });

        app.get("/products", async (req, res) => {
            const [rows] = await pool.query("SELECT * FROM Products");
            res.json(rows);
        });

        app.get("/products/:id", async (req, res) => {
            const [rows] = await pool.query("SELECT * FROM Products WHERE id = ?", [req.params.id]);
            if (!rows[0]) return res.status(404).json({ error: "Không tìm thấy" });
            res.json(rows[0]);
        });

        app.post("/products", async (req, res) => {
            const { name, price, oldPrice, cat, imageUrl } = req.body;
            const [result] = await pool.query(
                "INSERT INTO Products (name, price, oldPrice, cat, imageUrl) VALUES (?, ?, ?, ?, ?)",
                [name, price, oldPrice, cat, imageUrl]
            );
            const [rows] = await pool.query("SELECT * FROM Products WHERE id = ?", [result.insertId]);
            res.json(rows[0]);
        });

        app.put('/products/flashsale/:id', async (req, res) => {
            try {
                const { id } = req.params;
                const { name, price, oldPrice, salePrice, cat, imageUrl } = req.body;
                await pool.query(
                    'UPDATE Products SET name=?, price=?, oldPrice=?, salePrice=?, cat=?, imageUrl=? WHERE id=? AND isFlashSale=1',
                    [name, price ?? null, oldPrice ?? null, salePrice ?? null, cat ?? null, imageUrl ?? null, id]
                );
                const [rows] = await pool.query('SELECT * FROM Products WHERE id = ?', [id]);
                if (!rows[0]) return res.status(404).json({ error: 'Không tìm thấy sản phẩm' });
                res.json(rows[0]);
            } catch (err) {
                res.status(500).json({ message: 'Lỗi server: ' + String(err) });
            }
        });

        app.delete('/products/flashsale/:id', async (req, res) => {
            try {
                await pool.query('DELETE FROM Products WHERE id = ? AND isFlashSale = 1', [req.params.id]);
                res.json({ message: 'Đã xóa sản phẩm flash sale' });
            } catch (err) {
                res.status(500).json({ message: 'Lỗi server: ' + String(err) });
            }
        });

        app.post('/products/flashsale', async (req, res) => {
            try {
                const { name, price, oldPrice, salePrice, cat, imageUrl } = req.body;
                if (!name) return res.status(400).json({ message: 'Tên sản phẩm là bắt buộc' });
                const [result] = await pool.query(
                    'INSERT INTO Products (name, price, oldPrice, salePrice, cat, imageUrl, isFlashSale) VALUES (?, ?, ?, ?, ?, ?, 1)',
                    [name, price ?? null, oldPrice ?? null, salePrice ?? null, cat ?? null, imageUrl ?? null]
                );
                const [rows] = await pool.query('SELECT * FROM Products WHERE id = ?', [result.insertId]);
                res.status(201).json(rows[0]);
            } catch (err) {
                res.status(500).json({ message: 'Lỗi server: ' + String(err) });
            }
        });

        // ── ORDERS ───────────────────────────────────────────────

        app.get("/orders", authMiddleware, async (req, res) => {
            try {
                const limit = req.query.limit ? parseInt(String(req.query.limit)) : 20;
                const status = req.query.status ? String(req.query.status) : undefined;
                let query = "SELECT * FROM orders WHERE userId = ?";
                const params = [req.userId];
                if (status) { query += " AND status = ?"; params.push(status); }
                query += " ORDER BY createdAt DESC LIMIT ?";
                params.push(limit);
                const [orders] = await pool.query(query, params);
                const ordersWithItems = await Promise.all(orders.map(async (order) => {
                    const [items] = await pool.query("SELECT * FROM order_items WHERE orderId = ?", [order.id]);
                    return { ...order, items: items || [] };
                }));
                res.json({ orders: ordersWithItems });
            } catch (err) {
                res.status(500).json({ message: "Lỗi server" });
            }
        });

        app.get("/orders/:orderId", authMiddleware, async (req, res) => {
            try {
                const [orders] = await pool.query(
                    "SELECT * FROM orders WHERE id = ? AND userId = ?",
                    [req.params.orderId, req.userId]
                );
                if (!orders.length) return res.status(404).json({ message: "Không tìm thấy đơn hàng" });
                const [items] = await pool.query("SELECT * FROM order_items WHERE orderId = ?", [req.params.orderId]);
                res.json({ order: { ...orders[0], items: items || [] } });
            } catch (err) {
                res.status(500).json({ message: "Lỗi server" });
            }
        });

        app.post("/orders", authMiddleware, async (req, res) => {
            try {
                const { orderCode, items, totalAmount, paymentMethod, shippingAddress, estimatedDelivery } = req.body;
                if (!items || items.length === 0) {
                    return res.status(400).json({ message: "Đơn hàng phải có sản phẩm" });
                }
                const [result] = await pool.query(
                    `INSERT INTO orders (userId, orderCode, totalAmount, status, paymentMethod, shippingAddress, estimatedDelivery, createdAt, updatedAt)
                     VALUES (?, ?, ?, ?, ?, ?, ?, NOW(), NOW())`,
                    [req.userId, orderCode, totalAmount, "pending", paymentMethod, shippingAddress, estimatedDelivery || null]
                );
                const orderId = result.insertId;
                for (const item of items) {
                    await pool.query(
                        `INSERT INTO order_items (orderId, productId, productName, price, quantity, note) VALUES (?, ?, ?, ?, ?, ?)`,
                        [orderId, item.productId, item.productName, item.price, item.quantity, item.note || null]
                    );
                }
                const [orders] = await pool.query("SELECT * FROM orders WHERE id = ?", [orderId]);
                const [orderItems] = await pool.query("SELECT * FROM order_items WHERE orderId = ?", [orderId]);
                res.status(201).json({ message: "Đơn hàng được tạo thành công", order: { ...orders[0], items: orderItems } });
            } catch (err) {
                console.error(err);
                res.status(500).json({ message: "Lỗi server" });
            }
        });

        app.put("/orders/:orderId", authMiddleware, async (req, res) => {
            try {
                const { orderId } = req.params;
                const { status, estimatedDelivery } = req.body;
                const validStatuses = ["pending", "confirmed", "preparing", "on_the_way", "delivered", "cancelled"];
                if (status && !validStatuses.includes(status)) {
                    return res.status(400).json({ message: "Trạng thái không hợp lệ" });
                }
                const [orderCheck] = await pool.query(
                    "SELECT id FROM orders WHERE id = ? AND userId = ?", [orderId, req.userId]
                );
                if (!orderCheck.length) return res.status(403).json({ message: "Không có quyền cập nhật đơn hàng này" });
                let query = "UPDATE orders SET updatedAt = NOW()";
                const params = [];
                if (status) { query += ", status = ?"; params.push(status); }
                if (estimatedDelivery) { query += ", estimatedDelivery = ?"; params.push(estimatedDelivery); }
                query += " WHERE id = ?";
                params.push(orderId);
                await pool.query(query, params);
                const [orders] = await pool.query("SELECT * FROM orders WHERE id = ?", [orderId]);
                const [items] = await pool.query("SELECT * FROM order_items WHERE orderId = ?", [orderId]);
                res.json({ message: "Cập nhật đơn hàng thành công", order: { ...orders[0], items: items || [] } });
            } catch (err) {
                res.status(500).json({ message: "Lỗi server" });
            }
        });

        app.put("/orders/:orderId/cancel", authMiddleware, async (req, res) => {
            try {
                const { orderId } = req.params;
                const [orders] = await pool.query(
                    "SELECT * FROM orders WHERE id = ? AND userId = ?", [orderId, req.userId]
                );
                if (!orders.length) return res.status(404).json({ message: "Không tìm thấy đơn hàng" });
                if (!["pending", "confirmed"].includes(orders[0].status)) {
                    return res.status(400).json({ message: "Chỉ có thể hủy đơn hàng ở trạng thái chờ xác nhận hoặc đã xác nhận" });
                }
                await pool.query("UPDATE orders SET status = ?, updatedAt = NOW() WHERE id = ?", ["cancelled", orderId]);
                const [updated] = await pool.query("SELECT * FROM orders WHERE id = ?", [orderId]);
                const [items] = await pool.query("SELECT * FROM order_items WHERE orderId = ?", [orderId]);
                res.json({ message: "Đơn hàng đã được hủy", order: { ...updated[0], items: items || [] } });
            } catch (err) {
                res.status(500).json({ message: "Lỗi server" });
            }
        });

        // ── BULK ORDERS ──────────────────────────────────────────

        app.post("/bulk-orders", authMiddleware, async (req, res) => {
            try {
                const { orderCode, orderDate, items, totalPrice } = req.body;
                if (!items || items.length === 0) return res.status(400).json({ message: "Đơn hàng phải có sản phẩm" });
                const [result] = await pool.query(
                    `INSERT INTO bulk_orders (userId, orderCode, orderDate, totalPrice, status, createdAt) VALUES (?, ?, ?, ?, 'pending', NOW())`,
                    [req.userId, orderCode, orderDate, totalPrice]
                );
                const bulkOrderId = result.insertId;
                for (const item of items) {
                    await pool.query(
                        `INSERT INTO bulk_order_items (bulkOrderId, productId, productName, kg, pricePerKg, subtotal, note) VALUES (?, ?, ?, ?, ?, ?, ?)`,
                        [bulkOrderId, item.productId, item.productName, item.kg, item.pricePerKg, item.subtotal, item.note || null]
                    );
                }
                const [orders] = await pool.query("SELECT * FROM bulk_orders WHERE id = ?", [bulkOrderId]);
                const [orderItems] = await pool.query("SELECT * FROM bulk_order_items WHERE bulkOrderId = ?", [bulkOrderId]);
                res.status(201).json({ message: "Đơn hàng số lượng lớn đã được gửi đến Admin", order: { ...orders[0], items: orderItems || [] } });
            } catch (err) {
                console.error("Bulk order error:", err);
                res.status(500).json({ message: "Lỗi server khi tạo đơn hàng" });
            }
        });

        app.get("/bulk-orders", authMiddleware, async (req, res) => {
            try {
                const [orders] = await pool.query(
                    "SELECT * FROM bulk_orders WHERE userId = ? ORDER BY createdAt DESC", [req.userId]
                );
                const ordersWithItems = await Promise.all(orders.map(async (order) => {
                    const [items] = await pool.query("SELECT * FROM bulk_order_items WHERE bulkOrderId = ?", [order.id]);
                    return { ...order, items: items || [] };
                }));
                res.json({ orders: ordersWithItems });
            } catch (err) {
                res.status(500).json({ message: "Lỗi server" });
            }
        });

        // ── ADMIN: ORDERS ────────────────────────────────────────

        app.get("/admin/bulk-orders", authMiddleware, adminMiddleware, async (req, res) => {
            try {
                const status = req.query.status ? String(req.query.status) : undefined;
                let query = `SELECT bo.*, u.name as userName, u.phone as userPhone, u.email as userEmail
                             FROM bulk_orders bo JOIN users u ON bo.userId = u.id`;
                const params = [];
                if (status) { query += " WHERE bo.status = ?"; params.push(status); }
                query += " ORDER BY bo.createdAt DESC";
                const [orders] = await pool.query(query, params);
                const ordersWithItems = await Promise.all(orders.map(async (order) => {
                    const [items] = await pool.query("SELECT * FROM bulk_order_items WHERE bulkOrderId = ?", [order.id]);
                    return { ...order, items: items || [] };
                }));
                res.json({ orders: ordersWithItems });
            } catch (err) {
                res.status(500).json({ message: "Lỗi server" });
            }
        });

        app.put("/admin/bulk-orders/:id/status", authMiddleware, adminMiddleware, async (req, res) => {
            try {
                const { id } = req.params;
                const { status } = req.body;
                const validStatuses = ["pending", "confirmed", "delivering", "delivered", "cancelled"];
                if (!status || !validStatuses.includes(status)) return res.status(400).json({ message: "Trạng thái không hợp lệ" });
                await pool.query("UPDATE bulk_orders SET status = ? WHERE id = ?", [status, id]);
                res.json({ message: "Cập nhật trạng thái thành công" });
            } catch (err) {
                res.status(500).json({ message: "Lỗi server" });
            }
        });

        app.get("/admin/orders", authMiddleware, adminMiddleware, async (req, res) => {
            try {
                const status = req.query.status ? String(req.query.status) : undefined;
                const limit = req.query.limit ? parseInt(String(req.query.limit)) : 50;
                let query = `SELECT o.*, u.name as userName, u.phone as userPhone, u.email as userEmail
                             FROM orders o JOIN users u ON o.userId = u.id`;
                const params = [];
                if (status) { query += " WHERE o.status = ?"; params.push(status); }
                query += " ORDER BY o.createdAt DESC LIMIT ?";
                params.push(limit);
                const [orders] = await pool.query(query, params);
                const ordersWithItems = await Promise.all(orders.map(async (order) => {
                    const [items] = await pool.query("SELECT * FROM order_items WHERE orderId = ?", [order.id]);
                    return { ...order, items: items || [] };
                }));
                res.json({ orders: ordersWithItems });
            } catch (err) {
                res.status(500).json({ message: "Lỗi server" });
            }
        });

        app.get("/admin/orders/:orderId", authMiddleware, adminMiddleware, async (req, res) => {
            try {
                const [orders] = await pool.query(
                    `SELECT o.*, u.name as userName, u.phone as userPhone, u.email as userEmail
                     FROM orders o JOIN users u ON o.userId = u.id WHERE o.id = ?`,
                    [req.params.orderId]
                );
                if (!orders.length) return res.status(404).json({ message: "Không tìm thấy đơn hàng" });
                const [items] = await pool.query("SELECT * FROM order_items WHERE orderId = ?", [req.params.orderId]);
                res.json({ order: { ...orders[0], items: items || [] } });
            } catch (err) {
                res.status(500).json({ message: "Lỗi server" });
            }
        });

        app.put("/admin/orders/:orderId/status", authMiddleware, adminMiddleware, async (req, res) => {
            try {
                const { orderId } = req.params;
                const { status } = req.body;
                const validStatuses = ["pending", "confirmed", "preparing", "on_the_way", "delivered", "cancelled"];
                if (!status || !validStatuses.includes(status)) return res.status(400).json({ message: "Trạng thái không hợp lệ" });

                const [orderCheck] = await pool.query("SELECT id, status FROM orders WHERE id = ?", [orderId]);
                if (!orderCheck.length) return res.status(404).json({ message: "Không tìm thấy đơn hàng" });

                const prevStatus = orderCheck[0].status;
                await pool.query("UPDATE orders SET status = ?, updatedAt = NOW() WHERE id = ?", [status, orderId]);

                if (status === 'delivered' && prevStatus !== 'delivered') {
                    await updateVipOnDelivered(orderId);
                }

                const [orders] = await pool.query(
                    `SELECT o.*, u.name as userName, u.phone as userPhone, u.email as userEmail
                     FROM orders o JOIN users u ON o.userId = u.id WHERE o.id = ?`, [orderId]
                );
                const [items] = await pool.query("SELECT * FROM order_items WHERE orderId = ?", [orderId]);
                res.json({ message: "Cập nhật trạng thái thành công", order: { ...orders[0], items: items || [] } });
            } catch (err) {
                res.status(500).json({ message: "Lỗi server" });
            }
        });

        app.get("/admin/stats", authMiddleware, adminMiddleware, async (req, res) => {
            try {
                const [[{ total }]]     = await pool.query("SELECT COUNT(*) as total FROM orders");
                const [[{ pending }]]   = await pool.query("SELECT COUNT(*) as pending FROM orders WHERE status = 'pending'");
                const [[{ confirmed }]] = await pool.query("SELECT COUNT(*) as confirmed FROM orders WHERE status = 'confirmed'");
                const [[{ delivered }]] = await pool.query("SELECT COUNT(*) as delivered FROM orders WHERE status = 'delivered'");
                const [[{ cancelled }]] = await pool.query("SELECT COUNT(*) as cancelled FROM orders WHERE status = 'cancelled'");
                const [[{ revenue }]]   = await pool.query("SELECT COALESCE(SUM(totalAmount), 0) as revenue FROM orders WHERE status = 'delivered'");
                res.json({ total, pending, confirmed, delivered, cancelled, revenue });
            } catch (err) {
                res.status(500).json({ message: "Lỗi server" });
            }
        });

        // ── ADMIN: USERS ─────────────────────────────────────────

        app.get('/admin/users', authMiddleware, adminMiddleware, async (req, res) => {
            try {
                const [rows] = await pool.query('SELECT id, email, name, username, phone, role, banned FROM users ORDER BY id DESC');
                res.json({ users: rows.map(r => ({ ...r, banned: !!r.banned })) });
            } catch (err) {
                res.status(500).json({ message: 'Lỗi server: ' + String(err) });
            }
        });

        app.post('/admin/users', authMiddleware, adminMiddleware, async (req, res) => {
            try {
                const { name, email, phone, role, banned, password } = req.body;
                if (!email) return res.status(400).json({ message: 'Email là bắt buộc' });
                await pool.query(
                    'INSERT INTO users (name, email, phone, password, role, banned) VALUES (?, ?, ?, ?, ?, ?)',
                    [name ?? null, email, phone ?? null, password ?? '', role ?? 'user', banned ? 1 : 0]
                );
                const [rows] = await pool.query('SELECT id, email, name, username, phone, role, banned FROM users WHERE email = ?', [email]);
                res.status(201).json({ user: { ...rows[0], banned: !!rows[0].banned } });
            } catch (err) {
                res.status(500).json({ message: 'Lỗi server' });
            }
        });

        app.put('/admin/users/:id', authMiddleware, adminMiddleware, async (req, res) => {
            try {
                const { id } = req.params;
                const { name, email, phone, role, banned } = req.body;
                const [targetRows] = await pool.query('SELECT id, role FROM users WHERE id = ?', [id]);
                const target = targetRows[0];
                if (!target) return res.status(404).json({ message: 'Không tìm thấy người dùng' });
                if (target.role === 'admin' && Number(id) !== Number(req.userId) && role && role !== 'admin') {
                    return res.status(403).json({ message: 'Không được thay đổi role của admin khác' });
                }
                const updates = [];
                const params = [];
                if (name !== undefined)   { updates.push('name = ?');   params.push(name); }
                if (email !== undefined)  { updates.push('email = ?');  params.push(email); }
                if (phone !== undefined)  { updates.push('phone = ?');  params.push(phone); }
                if (role !== undefined)   { updates.push('role = ?');   params.push(role); }
                if (banned !== undefined) { updates.push('banned = ?'); params.push(banned ? 1 : 0); }
                if (!updates.length) return res.status(400).json({ message: 'Không có trường để cập nhật' });
                params.push(id);
                await pool.query(`UPDATE users SET ${updates.join(', ')} WHERE id = ?`, params);
                const [rows] = await pool.query('SELECT id, email, name, username, phone, role, banned FROM users WHERE id = ?', [id]);
                res.json({ user: { ...rows[0], banned: !!rows[0].banned } });
            } catch (err) {
                res.status(500).json({ message: 'Lỗi server' });
            }
        });

        app.delete('/admin/users/:id', authMiddleware, adminMiddleware, async (req, res) => {
            try {
                const { id } = req.params;
                const [targetRows] = await pool.query('SELECT id, role FROM users WHERE id = ?', [id]);
                const target = targetRows[0];
                if (!target) return res.status(404).json({ message: 'Không tìm thấy người dùng' });
                if (target.role === 'admin' && Number(id) !== Number(req.userId)) {
                    return res.status(403).json({ message: 'Không được xóa admin khác' });
                }
                await pool.query('DELETE FROM users WHERE id = ?', [id]);
                res.json({ message: 'Đã xóa người dùng' });
            } catch (err) {
                res.status(500).json({ message: 'Lỗi server' });
            }
        });

        app.post('/admin/users/:id/ban', authMiddleware, adminMiddleware, async (req, res) => {
            try {
                const { id } = req.params;
                const { banned } = req.body;
                const [targetRows] = await pool.query('SELECT id, role FROM users WHERE id = ?', [id]);
                const target = targetRows[0];
                if (!target) return res.status(404).json({ message: 'Không tìm thấy người dùng' });
                if (target.role === 'admin' && Number(id) !== Number(req.userId)) {
                    return res.status(403).json({ message: 'Không được cấm admin khác' });
                }
                await pool.query('UPDATE users SET banned = ? WHERE id = ?', [banned ? 1 : 0, id]);
                res.json({ message: banned ? 'Đã cấm người dùng' : 'Đã bỏ cấm người dùng' });
            } catch (err) {
                res.status(500).json({ message: 'Lỗi server' });
            }
        });

        // ── CATEGORIES ───────────────────────────────────────────

        app.get('/categories', async (req, res) => {
            try {
                const [rows] = await pool.query('SELECT * FROM categories ORDER BY id ASC');
                res.json({ categories: rows });
            } catch (err) {
                res.status(500).json({ message: 'Lỗi server' });
            }
        });

        app.get('/admin/categories', authMiddleware, adminMiddleware, async (req, res) => {
            try {
                const [rows] = await pool.query('SELECT * FROM categories ORDER BY id DESC');
                res.json({ categories: rows });
            } catch (err) {
                res.status(500).json({ message: 'Lỗi server: ' + String(err) });
            }
        });

        app.post('/admin/categories', authMiddleware, adminMiddleware, async (req, res) => {
            try {
                const { name, slug, imageUrl } = req.body;
                if (!name || !slug) return res.status(400).json({ message: 'Tên và slug là bắt buộc' });
                const [result] = await pool.query(
                    'INSERT INTO categories (name, slug, imageUrl) VALUES (?, ?, ?)',
                    [name, slug, imageUrl ?? null]
                );
                const [rows] = await pool.query('SELECT * FROM categories WHERE id = ?', [result.insertId]);
                res.status(201).json({ category: rows[0] });
            } catch (err) {
                res.status(500).json({ message: 'Lỗi server: ' + String(err) });
            }
        });

        app.put('/admin/categories/:id', authMiddleware, adminMiddleware, async (req, res) => {
            try {
                const { id } = req.params;
                const { name, slug, imageUrl } = req.body;
                await pool.query('UPDATE categories SET name=?, slug=?, imageUrl=? WHERE id=?', [name, slug, imageUrl ?? null, id]);
                const [rows] = await pool.query('SELECT * FROM categories WHERE id = ?', [id]);
                res.json({ category: rows[0] });
            } catch (err) {
                res.status(500).json({ message: 'Lỗi server: ' + String(err) });
            }
        });

        app.delete('/admin/categories/:id', authMiddleware, adminMiddleware, async (req, res) => {
            try {
                await pool.query('DELETE FROM categories WHERE id = ?', [req.params.id]);
                res.json({ message: 'Đã xóa danh mục' });
            } catch (err) {
                res.status(500).json({ message: 'Lỗi server: ' + String(err) });
            }
        });

        // ── ADMIN: PRODUCTS ──────────────────────────────────────

        app.get('/admin/products', authMiddleware, adminMiddleware, async (req, res) => {
            try {
                const [rows] = await pool.query('SELECT * FROM Products ORDER BY id DESC');
                res.json({ products: rows });
            } catch (err) {
                res.status(500).json({ message: 'Lỗi server: ' + String(err) });
            }
        });

        app.post('/admin/products', authMiddleware, adminMiddleware, async (req, res) => {
            try {
                const { name, price, oldPrice, cat, imageUrl, isFlashSale, salePrice, priceValue } = req.body;
                if (!name) return res.status(400).json({ message: 'Tên sản phẩm là bắt buộc' });
                const [result] = await pool.query(
                    'INSERT INTO Products (name, price, oldPrice, cat, imageUrl, isFlashSale, salePrice, priceValue) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
                    [name, price ?? null, oldPrice ?? null, cat ?? null, imageUrl ?? null, isFlashSale ? 1 : 0, salePrice ?? null, priceValue ?? 0]
                );
                const [rows] = await pool.query('SELECT * FROM Products WHERE id = ?', [result.insertId]);
                res.status(201).json({ product: rows[0] });
            } catch (err) {
                res.status(500).json({ message: 'Lỗi server: ' + String(err) });
            }
        });

        app.put('/admin/products/:id', authMiddleware, adminMiddleware, async (req, res) => {
            try {
                const { id } = req.params;
                const { name, price, oldPrice, cat, imageUrl, isFlashSale, salePrice, priceValue } = req.body;
                await pool.query(
                    'UPDATE Products SET name=?, price=?, oldPrice=?, cat=?, imageUrl=?, isFlashSale=?, salePrice=?, priceValue=? WHERE id=?',
                    [name, price ?? null, oldPrice ?? null, cat ?? null, imageUrl ?? null, isFlashSale ? 1 : 0, salePrice ?? null, priceValue ?? 0, id]
                );
                const [rows] = await pool.query('SELECT * FROM Products WHERE id = ?', [id]);
                res.json({ product: rows[0] });
            } catch (err) {
                res.status(500).json({ message: 'Lỗi server: ' + String(err) });
            }
        });

        app.delete('/admin/products/:id', authMiddleware, adminMiddleware, async (req, res) => {
            try {
                await pool.query('DELETE FROM Products WHERE id = ?', [req.params.id]);
                res.json({ message: 'Đã xóa sản phẩm' });
            } catch (err) {
                res.status(500).json({ message: 'Lỗi server: ' + String(err) });
            }
        });

        // ── PROMOTIONS ───────────────────────────────────────────

        app.get('/promotions', async (req, res) => {
            try {
                const [rows] = await pool.query('SELECT * FROM promotions ORDER BY id DESC');
                res.json({ promotions: rows.map(r => ({ ...r, isActive: !!r.isActive })) });
            } catch (err) {
                res.status(500).json({ message: 'Lỗi server: ' + String(err) });
            }
        });

        app.get('/promotions/active', async (req, res) => {
            try {
                const [rows] = await pool.query(
                    `SELECT * FROM promotions WHERE isActive = 1 AND startDate <= CURDATE() AND endDate >= CURDATE() ORDER BY id DESC`
                );
                res.json({ promotions: rows });
            } catch (err) {
                res.status(500).json({ message: 'Lỗi server' });
            }
        });

        app.post('/promotions/validate', authMiddleware, async (req, res) => {
            try {
                const { code, orderTotal } = req.body;
                const [rows] = await pool.query(
                    `SELECT * FROM promotions WHERE code = ? AND isActive = 1 AND startDate <= CURDATE() AND endDate >= CURDATE()`,
                    [code]
                );
                if (!rows.length) return res.status(404).json({ message: 'Mã không hợp lệ hoặc đã hết hạn' });
                const promo = rows[0];
                if (promo.maxUsage > 0 && promo.usedCount >= promo.maxUsage) {
                    return res.status(400).json({ message: 'Mã đã hết lượt sử dụng' });
                }
                if (orderTotal < promo.minOrderValue) {
                    return res.status(400).json({ message: `Đơn hàng tối thiểu ${promo.minOrderValue.toLocaleString('vi-VN')}đ` });
                }
                const discount = promo.discountType === 'percent'
                    ? Math.round(orderTotal * promo.discountValue / 100)
                    : promo.discountValue;
                res.json({ valid: true, promo: { ...promo, isActive: !!promo.isActive }, discount });
            } catch (err) {
                res.status(500).json({ message: 'Lỗi server' });
            }
        });

        app.post('/promotions/use', authMiddleware, async (req, res) => {
            try {
                const { code } = req.body;
                const [rows] = await pool.query('SELECT * FROM promotions WHERE code = ?', [code]);
                if (!rows.length) return res.status(404).json({ message: 'Mã không tồn tại' });
                await pool.query('UPDATE promotions SET usedCount = usedCount + 1 WHERE code = ?', [code]);
                res.json({ message: 'Đã ghi nhận sử dụng mã' });
            } catch (err) {
                res.status(500).json({ message: 'Lỗi server' });
            }
        });

        app.get('/admin/promotions', authMiddleware, adminMiddleware, async (req, res) => {
            try {
                const [rows] = await pool.query('SELECT * FROM promotions ORDER BY id DESC');
                res.json({ promotions: rows.map(r => ({ ...r, isActive: !!r.isActive })) });
            } catch (err) {
                res.status(500).json({ message: 'Lỗi server: ' + String(err) });
            }
        });

        app.post('/admin/promotions', authMiddleware, adminMiddleware, async (req, res) => {
            try {
                const { code, description, discountType, discountValue, minOrderValue, maxUsage, startDate, endDate, isActive } = req.body;
                if (!code) return res.status(400).json({ message: 'Mã khuyến mãi là bắt buộc' });
                const [result] = await pool.query(
                    `INSERT INTO promotions (code, description, discountType, discountValue, minOrderValue, maxUsage, startDate, endDate, isActive) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                    [code, description ?? null, discountType ?? 'percent', discountValue ?? 0, minOrderValue ?? 0, maxUsage ?? 0, startDate ?? null, endDate ?? null, isActive ? 1 : 0]
                );
                const [rows] = await pool.query('SELECT * FROM promotions WHERE id = ?', [result.insertId]);
                res.status(201).json({ promotion: { ...rows[0], isActive: !!rows[0].isActive } });
            } catch (err) {
                if (String(err).includes('Duplicate')) return res.status(400).json({ message: 'Mã khuyến mãi đã tồn tại' });
                res.status(500).json({ message: 'Lỗi server: ' + String(err) });
            }
        });

        app.put('/admin/promotions/:id', authMiddleware, adminMiddleware, async (req, res) => {
            try {
                const { id } = req.params;
                const { code, description, discountType, discountValue, minOrderValue, maxUsage, startDate, endDate, isActive } = req.body;
                await pool.query(
                    `UPDATE promotions SET code=?, description=?, discountType=?, discountValue=?, minOrderValue=?, maxUsage=?, startDate=?, endDate=?, isActive=? WHERE id=?`,
                    [code, description ?? null, discountType, discountValue, minOrderValue, maxUsage, startDate ?? null, endDate ?? null, isActive ? 1 : 0, id]
                );
                const [rows] = await pool.query('SELECT * FROM promotions WHERE id = ?', [id]);
                res.json({ promotion: { ...rows[0], isActive: !!rows[0].isActive } });
            } catch (err) {
                res.status(500).json({ message: 'Lỗi server: ' + String(err) });
            }
        });

        app.patch('/admin/promotions/:id/toggle', authMiddleware, adminMiddleware, async (req, res) => {
            try {
                await pool.query('UPDATE promotions SET isActive = NOT isActive WHERE id = ?', [req.params.id]);
                const [rows] = await pool.query('SELECT * FROM promotions WHERE id = ?', [req.params.id]);
                res.json({ promotion: { ...rows[0], isActive: !!rows[0].isActive } });
            } catch (err) {
                res.status(500).json({ message: 'Lỗi server: ' + String(err) });
            }
        });

        app.delete('/admin/promotions/:id', authMiddleware, adminMiddleware, async (req, res) => {
            try {
                await pool.query('DELETE FROM promotions WHERE id = ?', [req.params.id]);
                res.json({ message: 'Đã xóa khuyến mãi' });
            } catch (err) {
                res.status(500).json({ message: 'Lỗi server: ' + String(err) });
            }
        });

        // ── VIP ROUTES ───────────────────────────────────────────

        app.get('/vip/tiers', async (req, res) => {
            res.json({ tiers: VIP_TIERS });
        });

        app.get('/vip/status', authMiddleware, async (req, res) => {
            try {
                const [rows] = await pool.query(
                    'SELECT id, name, email, vipTier, quarterlySpending, rewardPoints, vipQuarterKey, vipTierUpdatedAt FROM users WHERE id = ?',
                    [req.userId]
                );
                const user = rows[0];
                if (!user) return res.status(404).json({ message: 'User not found' });

                const currentTier = VIP_TIERS.find(t => t.key === user.vipTier) ?? null;
                const nextTier = currentTier
                    ? VIP_TIERS[VIP_TIERS.indexOf(currentTier) + 1] ?? null
                    : VIP_TIERS[0];

                res.json({
                    vipTier:           user.vipTier ?? null,
                    quarterlySpending: user.quarterlySpending ?? 0,
                    rewardPoints:      user.rewardPoints ?? 0,
                    currentTier,
                    nextTier,
                    progressToNext: nextTier
                        ? Math.min(100, Math.round(((user.quarterlySpending ?? 0) / nextTier.minSpending) * 100))
                        : 100,
                });
            } catch (err) {
                res.status(500).json({ message: 'Lỗi server: ' + String(err) });
            }
        });

        // ── ADMIN: INVENTORY ─────────────────────────────────────

        app.get('/admin/inventory/stats', authMiddleware, adminMiddleware, async (req, res) => {
            try {
                const [[{ totalProducts }]] = await pool.query('SELECT COUNT(*) as totalProducts FROM Products');
                const [[{ totalStock }]]    = await pool.query('SELECT COALESCE(SUM(stock),0) as totalStock FROM Products');
                const [[{ lowStock }]]      = await pool.query('SELECT COUNT(*) as lowStock FROM Products WHERE stock < 20');
                const [[{ flashSuggest }]]  = await pool.query('SELECT COUNT(*) as flashSuggest FROM Products WHERE stock > 50');

                const [[{ todayImport }]] = await pool.query(
                    `SELECT COALESCE(SUM(quantity),0) as todayImport FROM inventory_logs
                     WHERE type='import' AND DATE(createdAt)=CURDATE()`
                );
                const [[{ todayExport }]] = await pool.query(
                    `SELECT COALESCE(SUM(quantity),0) as todayExport FROM inventory_logs
                     WHERE type='export' AND DATE(createdAt)=CURDATE()`
                );

                const [weekChart] = await pool.query(
                    `SELECT DATE(createdAt) as date, type, SUM(quantity) as total
                     FROM inventory_logs
                     WHERE createdAt >= DATE_SUB(CURDATE(), INTERVAL 6 DAY)
                     GROUP BY DATE(createdAt), type
                     ORDER BY date ASC`
                );

                res.json({ totalProducts, totalStock, lowStock, flashSuggest, todayImport, todayExport, weekChart });
            } catch (err) {
                res.status(500).json({ message: 'Lỗi server: ' + String(err) });
            }
        });

        app.get('/admin/inventory/products', authMiddleware, adminMiddleware, async (req, res) => {
            try {
                const [rows] = await pool.query(
                    `SELECT p.*,
                            COALESCE(il_in.totalIn, 0)   AS totalIn,
                            COALESCE(il_out.totalOut, 0)  AS totalOut,
                            ifs.discountPct,
                            ifs.isActive AS fsActive
                     FROM Products p
                     LEFT JOIN (
                         SELECT productId, SUM(quantity) as totalIn
                         FROM inventory_logs WHERE type='import' GROUP BY productId
                     ) il_in ON il_in.productId = p.id
                     LEFT JOIN (
                         SELECT productId, SUM(quantity) as totalOut
                         FROM inventory_logs WHERE type IN ('export','flashsale') GROUP BY productId
                     ) il_out ON il_out.productId = p.id
                     LEFT JOIN inventory_flashsale ifs ON ifs.productId = p.id
                     ORDER BY p.id DESC`
                );
                res.json({ products: rows });
            } catch (err) {
                res.status(500).json({ message: 'Lỗi server: ' + String(err) });
            }
        });

        app.post('/admin/inventory/import', authMiddleware, adminMiddleware, async (req, res) => {
            try {
                const { productId, quantity, price, supplier, note } = req.body;
                if (!productId || !quantity || quantity < 1) {
                    return res.status(400).json({ message: 'productId và quantity là bắt buộc' });
                }
                const [products] = await pool.query('SELECT * FROM Products WHERE id = ?', [productId]);
                if (!products.length) return res.status(404).json({ message: 'Không tìm thấy sản phẩm' });
                await pool.query('UPDATE Products SET stock = stock + ? WHERE id = ?', [quantity, productId]);
                await pool.query(
                    `INSERT INTO inventory_logs (productId, productName, type, quantity, price, supplier, note, createdBy)
                     VALUES (?, ?, 'import', ?, ?, ?, ?, ?)`,
                    [productId, products[0].name, quantity, price ?? 0, supplier ?? null, note ?? null, req.userId]
                );
                const [updated] = await pool.query('SELECT * FROM Products WHERE id = ?', [productId]);
                res.json({ message: `Nhập kho thành công ${quantity} ${products[0].name}`, product: updated[0] });
            } catch (err) {
                res.status(500).json({ message: 'Lỗi server: ' + String(err) });
            }
        });

        app.post('/admin/inventory/export', authMiddleware, adminMiddleware, async (req, res) => {
            try {
                const { productId, quantity, receiver, reason, note } = req.body;
                if (!productId || !quantity || quantity < 1) {
                    return res.status(400).json({ message: 'productId và quantity là bắt buộc' });
                }
                const [products] = await pool.query('SELECT * FROM Products WHERE id = ?', [productId]);
                if (!products.length) return res.status(404).json({ message: 'Không tìm thấy sản phẩm' });
                if (products[0].stock < quantity) {
                    return res.status(400).json({ message: `Không đủ hàng! Tồn kho: ${products[0].stock}` });
                }
                await pool.query('UPDATE Products SET stock = stock - ? WHERE id = ?', [quantity, productId]);
                await pool.query(
                    `INSERT INTO inventory_logs (productId, productName, type, quantity, receiver, note, createdBy)
                     VALUES (?, ?, 'export', ?, ?, ?, ?)`,
                    [productId, products[0].name, quantity, receiver ?? null, `${reason ?? ''}${note ? ' - ' + note : ''}`, req.userId]
                );
                const [updated] = await pool.query('SELECT * FROM Products WHERE id = ?', [productId]);
                res.json({ message: `Xuất kho thành công ${quantity} ${products[0].name}`, product: updated[0] });
            } catch (err) {
                res.status(500).json({ message: 'Lỗi server: ' + String(err) });
            }
        });

        app.get('/admin/inventory/logs', authMiddleware, adminMiddleware, async (req, res) => {
            try {
                const type      = req.query.type    ? String(req.query.type)    : undefined;
                const productId = req.query.product  ? String(req.query.product) : undefined;
                const limit     = req.query.limit    ? parseInt(String(req.query.limit)) : 50;
                let query = `SELECT il.*, u.name as createdByName
                             FROM inventory_logs il
                             LEFT JOIN users u ON u.id = il.createdBy
                             WHERE 1=1`;
                const params = [];
                if (type)      { query += ' AND il.type = ?';      params.push(type); }
                if (productId) { query += ' AND il.productId = ?'; params.push(productId); }
                query += ' ORDER BY il.createdAt DESC LIMIT ?';
                params.push(limit);
                const [rows] = await pool.query(query, params);
                res.json({ logs: rows });
            } catch (err) {
                res.status(500).json({ message: 'Lỗi server: ' + String(err) });
            }
        });

        app.post('/admin/inventory/flashsale/toggle', authMiddleware, adminMiddleware, async (req, res) => {
            try {
                const { productId, discountPct, active } = req.body;
                if (!productId) return res.status(400).json({ message: 'productId là bắt buộc' });
                const [products] = await pool.query('SELECT * FROM Products WHERE id = ?', [productId]);
                if (!products.length) return res.status(404).json({ message: 'Không tìm thấy sản phẩm' });
                await pool.query(
                    `INSERT INTO inventory_flashsale (productId, discountPct, isActive, activatedAt)
                     VALUES (?, ?, ?, ?)
                     ON DUPLICATE KEY UPDATE
                       discountPct  = VALUES(discountPct),
                       isActive     = VALUES(isActive),
                       activatedAt  = VALUES(activatedAt)`,
                    [productId, discountPct ?? 20, active ? 1 : 0, active ? new Date() : null]
                );
                if (active) {
                    const salePrice = Math.round(products[0].price * (1 - (discountPct ?? 20) / 100));
                    await pool.query(
                        'UPDATE Products SET isFlashSale=1, salePrice=?, oldPrice=price WHERE id=?',
                        [salePrice, productId]
                    );
                    await pool.query(
                        `INSERT INTO inventory_logs (productId, productName, type, quantity, note, createdBy)
                         VALUES (?, ?, 'flashsale', 0, ?, ?)`,
                        [productId, products[0].name, `Kích hoạt Flash Sale -${discountPct ?? 20}%`, req.userId]
                    );
                } else {
                    await pool.query('UPDATE Products SET isFlashSale=0 WHERE id=?', [productId]);
                }
                res.json({ message: active ? 'Đã kích hoạt Flash Sale' : 'Đã tắt Flash Sale' });
            } catch (err) {
                res.status(500).json({ message: 'Lỗi server: ' + String(err) });
            }
        });

        app.put('/admin/inventory/products/:id/stock', authMiddleware, adminMiddleware, async (req, res) => {
            try {
                const { id } = req.params;
                const { stock, note } = req.body;
                if (stock === undefined || stock < 0) return res.status(400).json({ message: 'Stock không hợp lệ' });
                const [products] = await pool.query('SELECT * FROM Products WHERE id = ?', [id]);
                if (!products.length) return res.status(404).json({ message: 'Không tìm thấy sản phẩm' });
                const diff = stock - products[0].stock;
                await pool.query('UPDATE Products SET stock = ? WHERE id = ?', [stock, id]);
                if (diff !== 0) {
                    await pool.query(
                        `INSERT INTO inventory_logs (productId, productName, type, quantity, note, createdBy)
                         VALUES (?, ?, ?, ?, ?, ?)`,
                        [id, products[0].name, diff > 0 ? 'import' : 'export',
                         Math.abs(diff), note ?? 'Điều chỉnh thủ công', req.userId]
                    );
                }
                const [updated] = await pool.query('SELECT * FROM Products WHERE id = ?', [id]);
                res.json({ product: updated[0] });
            } catch (err) {
                res.status(500).json({ message: 'Lỗi server: ' + String(err) });
            }
        });

        // ── 404 ──────────────────────────────────────────────────

        app.use((req, res) => {
            console.log(`❌ 404: ${req.method} ${req.path}`);
            res.status(404).json({ message: `Endpoint không tìm thấy: ${req.path}` });
        });

        app.listen(3000, "0.0.0.0", () => {
            console.log("🚀 API đang chạy tại http://0.0.0.0:3000");
        });

    } catch (err) {
        console.error("❌ Lỗi kết nối MySQL:", err.message);
        process.exit(1);
    }
}

console.log("🔄 Đang khởi động server...");
startServer();
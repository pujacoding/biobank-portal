import { query } from '../services/dbService.js';

const generateSubjectId = () => 'ANV-VET-' + Math.random().toString(36).substring(2, 8).toUpperCase();

/**
 * Register a new specimen sample
 */
export async function registerSample(req, res, next) {
  try {
    console.log("req.body in registerSample:", req.body);
    let { 
      gender, sex, age, age_unit, date_of_birth,
      animal_id, species, breed, owner_custodian_id, veterinary_diagnosis, collection_facility,
      specimen_type_id, specimen_type, sample_volume, consent_template_id, consent_template_ids, 
      container_type, container_count, subject_id: inputSubjectId, diagnosis 
    } = req.body;

    // Resolve specimen_type_id if missing but specimen_type is present
    if (!specimen_type_id && specimen_type) {
      const typeRes = await query("SELECT id FROM specimen_types WHERE LOWER(specimen_name) = LOWER($1)", [specimen_type.trim()]);
      if (typeRes.rows.length > 0) {
        specimen_type_id = typeRes.rows[0].id;
      }
    }

    // Resolve specimen_type if missing but specimen_type_id is present
    if (!specimen_type && specimen_type_id) {
      const typeRes = await query("SELECT specimen_name FROM specimen_types WHERE id = $1", [specimen_type_id]);
      if (typeRes.rows.length > 0) {
        specimen_type = typeRes.rows[0].specimen_name;
      }
    }

    const currentYear = new Date().getFullYear();
    const finalSex = sex || gender || 'Unknown';
    const finalSpecies = species || 'Dog';
    const finalBreed = breed || '';
    const finalAnimalId = (animal_id || inputSubjectId || '').trim() || `ANV-VET-${currentYear}-${Math.random().toString(36).substring(2, 8).toUpperCase()}`;
    const finalDiagnosis = veterinary_diagnosis || diagnosis || 'Healthy Control';

    if (!finalSex || !specimen_type_id || !specimen_type || !sample_volume) {
      return res.status(400).json({ error: "Missing required fields for animal or specimen information" });
    }

    let selectedIds = [];
    if (Array.isArray(consent_template_ids) && consent_template_ids.length > 0) {
      selectedIds = consent_template_ids.map(String);
    } else if (consent_template_id) {
      selectedIds = [String(consent_template_id)];
    }

    if (selectedIds.length === 0) {
      // Auto-default to the first active consent template
      const activeTemplates = await query("SELECT template_id FROM consent_templates WHERE status = 'Active' ORDER BY template_id ASC LIMIT 1");
      if (activeTemplates.rows.length > 0) {
        selectedIds = [String(activeTemplates.rows[0].template_id)];
      } else {
        selectedIds = ['1']; // Fallback
      }
    }

    const firstTemplateId = parseInt(selectedIds[0], 10);
    const finalAgeUnit = (age_unit && String(age_unit).toLowerCase().startsWith('month')) ? 'Months' : 'Years';
    const maxAge = finalAgeUnit === 'Months' ? 1200 : 120;
    const numericAge = (age !== undefined && age !== null && age !== '') ? parseInt(age, 10) : 0;
    const numericVolume = parseFloat(sample_volume);

    if (isNaN(numericAge) || numericAge < 0 || numericAge > maxAge) {
      return res.status(400).json({ error: `Invalid age format. Age must be between 0 and ${maxAge} ${finalAgeUnit}.` });
    }
    if (isNaN(numericVolume) || numericVolume <= 0) {
      return res.status(400).json({ error: "Sample volume must be greater than zero" });
    }

    const collector_id = req.user.userId;
    let lab_id = req.user.labId;
    if ((!lab_id || isNaN(parseInt(lab_id, 10))) && collection_facility) {
      const matchLab = await query("SELECT id FROM labs WHERE LOWER(name) = LOWER($1)", [collection_facility.trim()]);
      if (matchLab.rows.length > 0) {
        lab_id = matchLab.rows[0].id;
      }
    }

    // Run independent validation & metadata lookups in parallel
    const [specTypeCheck, templateResult, userResult, labNameRes] = await Promise.all([
      query("SELECT * FROM specimen_types WHERE id = $1 AND status = 'Active'", [specimen_type_id]),
      query("SELECT version FROM consent_templates WHERE template_id = $1", [firstTemplateId]),
      query(`
        SELECT u.name, r.role_name as role
        FROM users u
        LEFT JOIN roles r ON u.role_id = r.role_id
        WHERE u.id = $1
      `, [collector_id]),
      lab_id ? query("SELECT name FROM labs WHERE id = $1", [lab_id]) : Promise.resolve({ rows: [] })
    ]);

    if (specTypeCheck.rows.length === 0) {
      return res.status(400).json({ error: "Invalid or inactive specimen type selected." });
    }
    const selectedSpecType = specTypeCheck.rows[0];

    let resolvedSpecimenName = selectedSpecType.specimen_name;
    if (selectedSpecType.specimen_code === 'OTH' || selectedSpecType.specimen_name === 'Other') {
      if (!specimen_type || specimen_type.trim() === '' || specimen_type.trim() === 'Other') {
        return res.status(400).json({ error: "Please provide a custom specimen description for 'Other' type." });
      }
      resolvedSpecimenName = specimen_type.trim();
    }

    if (templateResult.rows.length === 0) {
      return res.status(400).json({ error: "Invalid consent template selected." });
    }
    const consent_version = templateResult.rows[0].version;

    const subject_id = finalAnimalId;
    
    const now = new Date();
    const localDate = now.toLocaleDateString('en-CA'); 
    const localTime = now.toTimeString().split(' ')[0]; 
    const collection_datetime = `${localDate} ${localTime}`;

    const userRow = userResult.rows[0] || { name: "System", role: "Collection Staff" };
    const collectorName = userRow.name;
    const collectorRole = userRow.role;

    const labName = labNameRes.rows[0]?.name || "ANIVORA BioBank Central Laboratory";
    const clientIp = req.headers['x-forwarded-for'] || req.socket.remoteAddress || "";

    const finalContainerType = container_type || 'Tube';
    const finalContainerCount = container_count ? parseInt(container_count, 10) : 1;

    // 1. Ensure animal record is persisted/upserted in animals table
    await query(`
      INSERT INTO animals (
        animal_id, species, breed, sex, age, age_unit, date_of_birth, owner_custodian_id, veterinary_diagnosis, collection_facility, updated_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, CURRENT_TIMESTAMP)
      ON CONFLICT (animal_id) DO UPDATE SET
        species = EXCLUDED.species,
        breed = COALESCE(NULLIF(EXCLUDED.breed, ''), animals.breed),
        sex = EXCLUDED.sex,
        age = COALESCE(EXCLUDED.age, animals.age),
        age_unit = COALESCE(EXCLUDED.age_unit, animals.age_unit),
        date_of_birth = COALESCE(EXCLUDED.date_of_birth, animals.date_of_birth),
        owner_custodian_id = COALESCE(EXCLUDED.owner_custodian_id, animals.owner_custodian_id),
        veterinary_diagnosis = COALESCE(EXCLUDED.veterinary_diagnosis, animals.veterinary_diagnosis),
        collection_facility = COALESCE(EXCLUDED.collection_facility, animals.collection_facility),
        updated_at = CURRENT_TIMESTAMP
    `, [
      finalAnimalId, finalSpecies, finalBreed, finalSex,
      numericAge, finalAgeUnit, date_of_birth || null, owner_custodian_id || null,
      finalDiagnosis, collection_facility || labName
    ]);

    let sample_id;
    let insertSuccess = false;
    let attempts = 0;

    while (!insertSuccess && attempts < 10) {
      attempts++;
      
      // Get the highest sample ID for the current year
      const lastSample = await query(
        "SELECT id FROM samples WHERE id LIKE $1 OR id LIKE $2 ORDER BY id DESC LIMIT 1",
        [`ANV-SMP-${currentYear}-%`, `AURA-SMP-${currentYear}-%`]
      );
      
      let nextNum = 1;
      if (lastSample.rows.length > 0) {
        const lastId = lastSample.rows[0].id;
        const parts = lastId.split('-');
        const lastNum = parseInt(parts[parts.length - 1], 10);
        if (!isNaN(lastNum)) {
          nextNum = lastNum + 1;
        }
      }
      
      sample_id = `ANV-SMP-${currentYear}-${String(nextNum).padStart(6, '0')}`;
      
      try {
        // Insert sample details in a transaction-equivalent parameterized query
        await query(
          `INSERT INTO samples (
            id, subject_id, gender, age, age_unit, specimen_type, specimen_type_id, sample_volume, container_type, container_count,
            collection_date, collection_time, collection_datetime, lab_id, collector_id, 
            consent_id, consent_status, barcode_status, status, consent_version, consent_template_id, consent_template_ids,
            diagnosis, animal_id, species, breed, owner_custodian_id, collection_facility
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, null, 'Pending', 'Unassigned', 'Collected', $16, $17, $18, $19, $20, $21, $22, $23, $24)`,
          [
            sample_id, subject_id, finalSex, numericAge, finalAgeUnit, resolvedSpecimenName, specimen_type_id, numericVolume, finalContainerType, finalContainerCount,
            localDate, localTime, collection_datetime, lab_id, collector_id,
            consent_version, firstTemplateId, JSON.stringify(selectedIds),
            finalDiagnosis, finalAnimalId, finalSpecies, finalBreed, owner_custodian_id || null, collection_facility || labName
          ]
        );
        insertSuccess = true;
      } catch (err) {
        // PostgreSQL unique_violation code is '23505'
        if (err.code === '23505') {
          console.warn(`Unique constraint violation for ID ${sample_id}, retrying next sequence number (attempt ${attempts})...`);
        } else {
          throw err;
        }
      }
    }

    if (!insertSuccess) {
      throw new Error("Failed to generate a unique Sample ID after multiple attempts.");
    }

    // Register Log in user_activity_logs
    await query(`
      INSERT INTO user_activity_logs (
        user_id, user_name, role, lab_name, module_name, action_type, entity_type, entity_id, old_value, new_value, ip_address
      ) VALUES ($1, $2, $3, $4, 'Sample Management', 'CREATE', 'Sample', $5, null, $6, $7)
    `, [
      collector_id, collectorName, collectorRole, labName, sample_id,
      `Registered veterinary sample ${sample_id} (Animal: ${finalAnimalId}, Species: ${finalSpecies}, Breed: ${finalBreed || 'N/A'}, Specimen: ${resolvedSpecimenName}, Authorization: ${consent_version}).`,
      clientIp
    ]);

    res.status(201).json({
      success: true,
      message: "Veterinary specimen sample registered successfully",
      sample: {
        id: sample_id,
        animal_id: finalAnimalId,
        subject_id,
        species: finalSpecies,
        breed: finalBreed,
        owner_custodian_id: owner_custodian_id || '',
        collection_facility: collection_facility || labName,
        veterinary_diagnosis: finalDiagnosis,
        gender: finalSex,
        sex: finalSex,
        age: numericAge,
        age_unit: finalAgeUnit,
        date_of_birth: date_of_birth || null,
        specimen_type: resolvedSpecimenName,
        specimen_type_id,
        sample_volume: numericVolume,
        container_type: finalContainerType,
        container_count: finalContainerCount,
        collection_date: localDate,
        collection_time: localTime,
        collection_datetime,
        status: 'Collected',
        consent_status: 'Pending',
        barcode_status: 'Unassigned',
        lab_id,
        collector_name: collectorName,
        collector_role: collectorRole,
        consent_version,
        consent_template_id: firstTemplateId,
        consent_template_ids: selectedIds
      }
    });

    invalidateDashboardStatsCache();
  } catch (error) {
    next(error);
  }
}

/**
 * Retrieve registered animals
 */
export async function getAnimals(req, res, next) {
  try {
    const { species, search } = req.query;
    let sql = `SELECT * FROM animals`;
    const params = [];
    const conditions = [];

    if (species && species !== 'All') {
      conditions.push(`species = $${params.length + 1}`);
      params.push(species);
    }
    if (search && search.trim()) {
      conditions.push(`(animal_id ILIKE $${params.length + 1} OR breed ILIKE $${params.length + 1} OR owner_custodian_id ILIKE $${params.length + 1})`);
      params.push(`%${search.trim()}%`);
    }

    if (conditions.length > 0) {
      sql += " WHERE " + conditions.join(" AND ");
    }
    sql += " ORDER BY created_at DESC LIMIT 200";

    const result = await query(sql, params);
    res.json({ success: true, animals: result.rows });
  } catch (error) {
    next(error);
  }
}

/**
 * Retrieve registered samples (scoped by RBAC criteria)
 */
export async function getSamples(req, res, next) {
  try {
    let userRow = req.user?.roleId
      ? { role_id: req.user.roleId, email: req.user.email, name: req.user.name }
      : null;
    if (!userRow) {
      const userCheck = await query("SELECT role_id, email, name FROM users WHERE id = $1", [req.user.userId]);
      userRow = userCheck.rows[0];
    }
    const userRoleId = parseInt(userRow?.role_id, 10);
    const isSuperAdmin = req.user.role === 'Super Admin' || userRoleId === 1;
    const isDemoUser = Boolean(
      (userRow?.email && userRow.email.toLowerCase().includes('demo')) ||
      (userRow?.name && userRow.name.toLowerCase().includes('demo')) ||
      (req.user?.email && req.user.email.toLowerCase().includes('demo'))
    );

    let sql = `
      SELECT s.*, 
             COALESCE(s.animal_id, a.animal_id, s.subject_id) as animal_id,
             COALESCE(s.species, a.species, 'Dog') as species,
             COALESCE(s.breed, a.breed, '') as breed,
             COALESCE(s.owner_custodian_id, a.owner_custodian_id, '') as owner_custodian_id,
             COALESCE(a.veterinary_diagnosis, s.diagnosis, 'Healthy Control') as veterinary_diagnosis,
             COALESCE(a.collection_facility, s.collection_facility, l.name, 'Main Veterinary Facility') as collection_facility,
             COALESCE(a.sex, s.gender, 'Unknown') as sex,
             COALESCE(s.age_unit, a.age_unit, 'Years') as age_unit,
             u.name as collector_name, 
             l.name as lab_name,
             COALESCE(c.verification_status, s.consent_status) as consent_status,
             COALESCE(c.consent_version, s.consent_version) as consent_version,
             c.consent_date,
             c.document_url,
             c.withdrawn_at,
             c.withdrawn_by,
             c.submitted_by,
             c.submitted_date,
             c.consent_type,
             c.owner_custodian_name,
             c.ethics_permit_ref,
             c.authorization_type,
             b.barcode_value as barcode_text,
             b.qr_code_base64,
             b.code128_base64,
             sh.shipment_destination
      FROM samples s
      LEFT JOIN animals a ON s.animal_id = a.animal_id OR s.subject_id = a.animal_id
      LEFT JOIN users u ON s.collector_id = u.id
      LEFT JOIN labs l ON s.lab_id = l.id
      LEFT JOIN consent c ON s.consent_id = c.id
      LEFT JOIN barcodes b ON s.id = b.sample_id AND b.status NOT IN ('VOIDED', 'Inactive')
      LEFT JOIN (
        SELECT ss1.sample_id, sh1.destination as shipment_destination
        FROM shipment_samples ss1
        JOIN shipments sh1 ON ss1.shipment_id = sh1.id
        WHERE sh1.created_at = (
          SELECT MAX(sh2.created_at)
          FROM shipment_samples ss2
          JOIN shipments sh2 ON ss2.shipment_id = sh2.id
          WHERE ss2.sample_id = ss1.sample_id
        )
      ) sh ON s.id = sh.sample_id
    `;
    const params = [];

    // RBAC & Demo Scoping
    if (isDemoUser) {
      // Demo user: only see samples registered by this demo user
      sql += " WHERE s.collector_id = $1";
      params.push(req.user.userId);
    } else if (userRoleId === 4) {
      // Collection staff: see their own collections
      if (req.user.labId) {
        sql += " WHERE s.lab_id = $1 AND s.collector_id = $2";
        params.push(req.user.labId, req.user.userId);
      } else {
        sql += " WHERE s.collector_id = $1";
        params.push(req.user.userId);
      }
    } else if (req.user.labId && !isSuperAdmin) {
      // Lab members: lab-scoped
      sql += " WHERE s.lab_id = $1";
      params.push(req.user.labId);
    } else if (!req.user.labId && !isSuperAdmin) {
      // Unassigned non-superadmin: see only own registered samples
      sql += " WHERE s.collector_id = $1";
      params.push(req.user.userId);
    } else if (req.user.labId && isSuperAdmin) {
      // Super Admin with active lab filter: show active lab samples, plus any received/accepted specimens awaiting storage or already stored in biobank units
      sql += ` WHERE (
        s.lab_id = $1 
        OR s.collection_facility ILIKE (SELECT '%' || name || '%' FROM labs WHERE id = $1)
        OR a.collection_facility ILIKE (SELECT '%' || name || '%' FROM labs WHERE id = $1)
        OR s.status IN ('Received', 'Accepted')
        OR s.location IS NOT NULL
      )`;
      params.push(req.user.labId);
    }

    if (req.query.species && req.query.species !== 'All') {
      sql += (params.length > 0 ? " AND " : " WHERE ") + `(s.species = $${params.length + 1} OR a.species = $${params.length + 1})`;
      params.push(req.query.species);
    }

    sql += " ORDER BY s.created_at DESC";

    const result = await query(sql, params);
    const globalTotal = result.rows.length;

    res.json({
      success: true,
      samples: result.rows,
      globalTotal: globalTotal
    });
  } catch (error) {
    next(error);
  }
}

/**
 * Retrieve tracking trace history for a specific specimen ID
 */
export async function getSampleAudit(req, res, next) {
  try {
    const { id } = req.params;
    
    const result = await query(`
      SELECT ba.audit_id, ba.action_type, ba.reason, ba.action_timestamp,
             u.name as performed_by_name, r.role_name as performed_by_role
      FROM barcode_audit ba
      LEFT JOIN users u ON ba.performed_by = u.id
      LEFT JOIN roles r ON u.role_id = r.role_id
      WHERE ba.sample_id = $1
      ORDER BY ba.action_timestamp DESC
    `, [id]);

    res.json({
      success: true,
      logs: result.rows
    });
  } catch (error) {
    next(error);
  }
}

/**
 * Public endpoint to fetch tracking coordinates and status for specimen
 */
export async function getPublicSample(req, res, next) {
  try {
    const { id } = req.params;

    const result = await query(`
      SELECT s.id, s.specimen_type, s.sample_volume, s.collection_date, s.collection_time, s.status,
             l.name as lab_name, l.location_address as lab_location
      FROM samples s
      LEFT JOIN labs l ON s.lab_id = l.id
      WHERE s.id = $1
    `, [id]);

    if (result.rows.length === 0) {
      return res.status(404).json({ error: "Specimen tracking ID not found in system directory" });
    }

    res.json({
      success: true,
      sample: result.rows[0]
    });
  } catch (error) {
    next(error);
  }
}

const DASHBOARD_CACHE_TTL_MS = 60000;
const dashboardStatsCache = new Map();

export function invalidateDashboardStatsCache() {
  dashboardStatsCache.clear();
}

/**
 * Get aggregated dashboard statistics
 */
export async function getDashboardStats(req, res, next) {
  try {
    const labId = req.user.labId;
    const userId = req.user.userId;
    const todayStr = new Date().toLocaleDateString('en-CA');
    const cacheKey = `${userId}_${labId || 'all'}_${todayStr}`;

    const cached = dashboardStatsCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return res.json({
        success: true,
        stats: cached.stats,
        cached: true
      });
    }

    let userRoleId = req.user.roleId;
    let isSuperAdmin = req.user.role === 'Super Admin' || userRoleId === 1;
    let isDemoUser = Boolean(
      (req.user.email && req.user.email.toLowerCase().includes('demo')) ||
      (req.user.name && req.user.name.toLowerCase().includes('demo'))
    );

    if (userRoleId === undefined || req.user.email === undefined) {
      const userCheck = await query("SELECT role_id, email, name FROM users WHERE id = $1", [userId]);
      const userRow = userCheck.rows[0];
      userRoleId = parseInt(userRow?.role_id, 10);
      isSuperAdmin = req.user.role === 'Super Admin' || userRoleId === 1;
      isDemoUser = Boolean(
        (userRow?.email && userRow.email.toLowerCase().includes('demo')) ||
        (userRow?.name && userRow.name.toLowerCase().includes('demo')) ||
        (req.user?.email && req.user.email.toLowerCase().includes('demo'))
      );
    }

    let sampleFilter = "";
    const params = [];

    if (isDemoUser) {
      sampleFilter = " WHERE collector_id = $1";
      params.push(userId);
    } else if (userRoleId === 4) {
      if (labId) {
        sampleFilter = " WHERE lab_id = $1 AND collector_id = $2";
        params.push(labId, userId);
      } else {
        sampleFilter = " WHERE collector_id = $1";
        params.push(userId);
      }
    } else if (labId) {
      sampleFilter = " WHERE lab_id = $1";
      params.push(labId);
    } else if (!isSuperAdmin) {
      sampleFilter = " WHERE collector_id = $1";
      params.push(userId);
    }

    const todayParamIdx = params.length + 1;

    const [aggRes, researchProjectsRes] = await Promise.all([
      query(
        `SELECT
          COUNT(*) AS total_samples,
          COUNT(*) FILTER (WHERE collection_date = $${todayParamIdx}) AS today_collection,
          COUNT(*) FILTER (WHERE status = 'Stored' OR (location IS NOT NULL AND status NOT IN ('Disposed', 'Released', 'Retrieved') AND retrieval_status = 'Stored')) AS stored_samples,
          COUNT(*) FILTER (WHERE status IN ('Released', 'Retrieved', 'Allocated') OR retrieval_status IN ('Released', 'Retrieved', 'Allocated')) AS released_samples,
          COUNT(*) FILTER (WHERE status = 'Disposed' OR retrieval_status = 'Disposed') AS disposed_samples
        FROM samples${sampleFilter}`,
        [...params, todayStr]
      ),
      isDemoUser
        ? Promise.resolve({ rows: [{ count: 0 }] })
        : query("SELECT COUNT(*) as count FROM studies")
    ]);

    const agg = aggRes.rows[0] || {};
    const totalSamples = parseInt(agg.total_samples || 0, 10);
    const todayCollection = parseInt(agg.today_collection || 0, 10);
    const storedSamples = parseInt(agg.stored_samples || 0, 10);
    const releasedSamples = parseInt(agg.released_samples || 0, 10);
    const disposedSamples = parseInt(agg.disposed_samples || 0, 10);

    let totalCapacity = 0;
    let availableStorage = 0;
    if (isDemoUser) {
      totalCapacity = 0;
      availableStorage = 0;
    } else if (labId || isSuperAdmin) {
      totalCapacity = 500;
      availableStorage = Math.max(0, totalCapacity - storedSamples);
    }

    const researchProjects = isDemoUser ? 0 : parseInt(researchProjectsRes.rows[0]?.count || 0, 10);
    const tempAlerts = 0;

    const stats = {
      totalSamples,
      todayCollection,
      storedSamples,
      releasedSamples,
      disposedSamples,
      availableStorage,
      totalCapacity,
      researchProjects,
      tempAlerts
    };

    dashboardStatsCache.set(cacheKey, {
      stats,
      expiresAt: Date.now() + DASHBOARD_CACHE_TTL_MS
    });

    res.json({
      success: true,
      stats
    });
  } catch (error) {
    next(error);
  }
}

/**
 * Mark a sample as Disposed
 */
export async function disposeSample(req, res, next) {
  try {
    const { id } = req.params;

    const sampleCheck = await query("SELECT lab_id, status FROM samples WHERE id = $1", [id]);
    if (sampleCheck.rows.length === 0) {
      return res.status(404).json({ error: "Sample not found" });
    }

    const sample = sampleCheck.rows[0];
    if (req.user.role !== 'Super Admin' && req.user.labId && sample.lab_id !== req.user.labId) {
      return res.status(403).json({ error: "Access denied: Sample belongs to another laboratory context." });
    }

    // Update status to 'Disposed' and clear location coordinates
    await query(
      "UPDATE samples SET status = 'Disposed', retrieval_status = 'Disposed', location = NULL WHERE id = $1",
      [id]
    );

    // Log the disposal event to compliance logs
    const clientIp = req.headers['x-forwarded-for'] || req.socket.remoteAddress || "";
    await query(`
      INSERT INTO user_activity_logs (user_id, user_name, role, lab_name, module_name, action_type, entity_type, entity_id, old_value, new_value, ip_address)
      VALUES ($1, $2, $3, $4, 'Sample Management', 'Sample Disposal', 'Sample', $5, $6, 'Disposed', $7)
    `, [
      req.user.userId,
      req.user.name || 'System',
      req.user.role || 'Operator',
      req.user.labName || 'ANIVORA BioBank',
      id,
      sample.status,
      clientIp
    ]);

    invalidateDashboardStatsCache();

    res.json({ success: true, message: `Sample ${id} has been successfully disposed.` });
  } catch (error) {
    next(error);
  }
}


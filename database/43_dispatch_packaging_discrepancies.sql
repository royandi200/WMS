-- Apply before enabling discrepancy reports and the shared confirmation gate.
-- This checkpoint belongs to a dispatch, not to an expiring WhatsApp draft.
CREATE TABLE IF NOT EXISTS despacho_embalaje_discrepancias (
  tipo ENUM('SIIGO','MAQUILA_3Q') NOT NULL,
  referencia_id INT UNSIGNED NOT NULL,
  estado ENUM('PENDIENTE','COTEJADO') NOT NULL,
  revision CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  detalles_json JSON NOT NULL,
  reportado_por INT UNSIGNED NOT NULL,
  cotejado_por INT UNSIGNED NULL,
  reportado_en DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  cotejado_en DATETIME NULL,
  PRIMARY KEY (tipo, referencia_id),
  FOREIGN KEY (reportado_por) REFERENCES usuarios(id),
  FOREIGN KEY (cotejado_por) REFERENCES usuarios(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

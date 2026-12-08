-- Durante la inicialización todavía no existe una réplica a la que esperar.
SET synchronous_commit = local;

CREATE TABLE IF NOT EXISTS transacciones (
    id UUID PRIMARY KEY,
    cuenta_origen VARCHAR(50) NOT NULL,
    cuenta_destino VARCHAR(50) NOT NULL,
    monto NUMERIC(12, 2) NOT NULL,
    moneda VARCHAR(10) NOT NULL,
    descripcion VARCHAR(255),
    estado VARCHAR(20) NOT NULL DEFAULT 'RECIBIDO',
    fecha TIMESTAMP NOT NULL,
    nodo TEXT
) PARTITION BY HASH (id);

-- Particionamiento horizontal por hash en 4 particiones
CREATE TABLE IF NOT EXISTS transacciones_p0 PARTITION OF transacciones
    FOR VALUES WITH (MODULUS 4, REMAINDER 0);

CREATE TABLE IF NOT EXISTS transacciones_p1 PARTITION OF transacciones
    FOR VALUES WITH (MODULUS 4, REMAINDER 1);

CREATE TABLE IF NOT EXISTS transacciones_p2 PARTITION OF transacciones
    FOR VALUES WITH (MODULUS 4, REMAINDER 2);

CREATE TABLE IF NOT EXISTS transacciones_p3 PARTITION OF transacciones
    FOR VALUES WITH (MODULUS 4, REMAINDER 3);

CREATE INDEX IF NOT EXISTS idx_transacciones_fecha ON transacciones (fecha DESC);

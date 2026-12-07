package main

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"hash/fnv"
	"io"
	"log"
	"net/http"
	"os"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/redis/go-redis/v9"
	"go.mongodb.org/mongo-driver/bson"
	"go.mongodb.org/mongo-driver/bson/primitive"
	"go.mongodb.org/mongo-driver/mongo"
	"go.mongodb.org/mongo-driver/mongo/options"
)

const (
	redisKeyCache      = "cache:auditorias"
	redisKeyPendientes = "cola:pendientes_mongo"
)

var (
	mongoURI   = getEnv("MONGO_URI", "mongodb://localhost:27017")
	serverPort = getEnv("PORT", "6000")
	dbName     = getEnv("MONGO_DB", "auditoria_db")
	colName    = getEnv("MONGO_COLLECTION", "auditorias")
	// Cantidad de particiones lógicas (colecciones) entre las que se reparten las auditorías.
	numParticiones = getEnvInt("MONGO_PARTICIONES", 4)
	// Configuración de Redis (caché compartida y cola offline para contingencia sin internet).
	redisAddr     = getEnv("REDIS_ADDR", "redis-cache:6379")
	cacheMaxItems = int64(getEnvInt("CACHE_MAX_ITEMS", 100))
	colaMaxItems  = int64(getEnvInt("COLA_MAX_ITEMS", 2000))
)

func getEnv(key, fallback string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return fallback
}

func getEnvInt(key string, fallback int) int {
	if v, err := strconv.Atoi(os.Getenv(key)); err == nil && v > 0 {
		return v
	}
	return fallback
}

type AuditoriaPayload struct {
	TransaccionID string `json:"transaccion_id"`
	CuentaOrigen  string `json:"cuenta_origen"`
	CuentaDestino string `json:"cuenta_destino"`
	Monto         any    `json:"monto"` // any para aceptar incluso montos malformados en transacciones fallidas
	Moneda        string `json:"moneda"`
	Descripcion   string `json:"descripcion,omitempty"`
	Estado        string `json:"estado,omitempty"`        // estado del evento (ej. EXITOSA, FALLIDA, CAIDA_B)
	DetalleError  string `json:"detalle_error,omitempty"` // motivo si hubo fallo
	NodoGateway   string `json:"nodo_gateway,omitempty"`
	NodoDominio   string `json:"nodo_dominio,omitempty"`
}

// RegistroAuditoria es el documento que se persiste en MongoDB y se replica en caché Redis.
type RegistroAuditoria struct {
	TransaccionID    string    `bson:"transaccion_id" json:"TransaccionID"`
	HashOperacion    string    `bson:"hash_operacion" json:"HashOperacion"`
	TimestampLlegada time.Time `bson:"timestamp_llegada" json:"TimestampLlegada"`
	IPOrigen         string    `bson:"ip_origen" json:"IPOrigen"`
	CuentaOrigen     string    `bson:"cuenta_origen" json:"CuentaOrigen"`
	CuentaDestino    string    `bson:"cuenta_destino" json:"CuentaDestino"`
	Monto            string    `bson:"monto" json:"Monto"`
	Moneda           string    `bson:"moneda" json:"Moneda"`
	Descripcion      string    `bson:"descripcion,omitempty" json:"Descripcion,omitempty"`
	Estado           string    `bson:"estado" json:"Estado"`
	DetalleError     string    `bson:"detalle_error,omitempty" json:"DetalleError,omitempty"`
	NodoGateway      string    `bson:"nodo_gateway,omitempty" json:"nodo_gateway,omitempty"`
	NodoDominio      string    `bson:"nodo_dominio,omitempty" json:"nodo_dominio,omitempty"`
	NodoAuditoria    string    `bson:"nodo_auditoria,omitempty" json:"nodo_auditoria,omitempty"`
	// Particionamiento lógico: clave usada para el hash y colección destino.
	ShardKey  string `bson:"shard_key,omitempty" json:"shard_key,omitempty"`
	Particion string `bson:"particion,omitempty" json:"particion,omitempty"`
}

var (
	mongoMu        sync.RWMutex
	mongoClient    *mongo.Client
	mongoOnline    bool
	indicesCreados bool

	redisClient *redis.Client
	nodeID, _   = os.Hostname()
)

// ===================== Conexión Redis (Caché + Cola Offline) =====================

func conectarRedis() {
	log.Printf("[MODULO-C] Conectando a caché Redis (%s)...", redisAddr)
	redisClient = redis.NewClient(&redis.Options{
		Addr:         redisAddr,
		DialTimeout:  2 * time.Second,
		ReadTimeout:  2 * time.Second,
		WriteTimeout: 2 * time.Second,
	})

	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()

	if err := redisClient.Ping(ctx).Err(); err != nil {
		log.Printf("[MODULO-C] Aviso: Redis no respondió al iniciar (%v). Se reintentará automáticamente.", err)
		return
	}
	log.Printf("[MODULO-C] Caché Redis conectada correctamente (límite lectura=%d, límite cola offline=%d)",
		cacheMaxItems, colaMaxItems)
}

func redisDisponible(ctx context.Context) bool {
	if redisClient == nil {
		return false
	}
	return redisClient.Ping(ctx).Err() == nil
}

// guardarEnCacheRedis mantiene en Redis las últimas cacheMaxItems auditorías (Cache-Aside).
func guardarEnCacheRedis(registro RegistroAuditoria) error {
	if redisClient == nil {
		return errors.New("cliente Redis no inicializado")
	}
	data, err := json.Marshal(registro)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()

	pipe := redisClient.Pipeline()
	pipe.LPush(ctx, redisKeyCache, data)
	pipe.LTrim(ctx, redisKeyCache, 0, cacheMaxItems-1)
	_, err = pipe.Exec(ctx)
	return err
}

// guardarEnContingenciaRedis guarda en caché de lectura Y en la cola de sincronización pendiente (Write-Behind).
func guardarEnContingenciaRedis(registro RegistroAuditoria) error {
	if redisClient == nil {
		return errors.New("cliente Redis no inicializado")
	}
	data, err := json.Marshal(registro)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()

	pipe := redisClient.Pipeline()
	pipe.LPush(ctx, redisKeyCache, data)
	pipe.LTrim(ctx, redisKeyCache, 0, cacheMaxItems-1)
	pipe.LPush(ctx, redisKeyPendientes, data)
	pipe.LTrim(ctx, redisKeyPendientes, 0, colaMaxItems-1)
	_, err = pipe.Exec(ctx)
	return err
}

// leerCacheRedis devuelve auditorías desde Redis cuando MongoDB Atlas no está disponible.
func leerCacheRedis(filtroTx string, limite int) ([]RegistroAuditoria, error) {
	if redisClient == nil {
		return nil, errors.New("cliente Redis no inicializado")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()

	rawItems, err := redisClient.LRange(ctx, redisKeyCache, 0, cacheMaxItems-1).Result()
	if err != nil {
		return nil, err
	}

	registros := make([]RegistroAuditoria, 0, limite)
	for _, raw := range rawItems {
		var reg RegistroAuditoria
		if err := json.Unmarshal([]byte(raw), &reg); err != nil {
			continue
		}
		if filtroTx != "" && reg.TransaccionID != filtroTx {
			continue
		}
		registros = append(registros, reg)
		if len(registros) >= limite {
			break
		}
	}
	return registros, nil
}

func contarListaRedis(ctx context.Context, key string) int64 {
	if redisClient == nil {
		return 0
	}
	n, err := redisClient.LLen(ctx, key).Result()
	if err != nil {
		return 0
	}
	return n
}

// precargarCacheDesdeMongo llena cache:auditorias al arrancar (si está vacía) con los últimos
// registros de MongoDB Atlas para que estén disponibles incluso si luego se corta internet.
func precargarCacheDesdeMongo() {
	if redisClient == nil {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	if contarListaRedis(ctx, redisKeyCache) > 0 {
		return
	}

	destinos := append(nombresParticiones(), colName)
	registros, fallidas := consultarParticiones(ctx, destinos, bson.D{}, cacheMaxItems)
	if fallidas == len(destinos) || len(registros) == 0 {
		return
	}

	// Insertar con RPUSH manteniendo orden descendente (el más reciente queda en índice 0).
	pipe := redisClient.Pipeline()
	for _, reg := range registros {
		if data, err := json.Marshal(reg); err == nil {
			pipe.RPush(ctx, redisKeyCache, data)
		}
	}
	pipe.LTrim(ctx, redisKeyCache, 0, cacheMaxItems-1)
	if _, err := pipe.Exec(ctx); err == nil {
		log.Printf("[MODULO-C] Caché Redis precargada con %d auditorías históricas desde MongoDB Atlas.", len(registros))
	}
}

// ===================== Conexión MongoDB Atlas (Resiliente / No Fatal) =====================

func getMongoClient() *mongo.Client {
	mongoMu.RLock()
	defer mongoMu.RUnlock()
	return mongoClient
}

func estaMongoOnline() bool {
	mongoMu.RLock()
	defer mongoMu.RUnlock()
	return mongoClient != nil && mongoOnline
}

func marcarMongoOnline(estado bool) {
	mongoMu.Lock()
	mongoOnline = estado
	mongoMu.Unlock()
}

func intentarConectarMongo() error {
	log.Printf("[MODULO-C] Intentando conectar a MongoDB Atlas...")

	clientOpts := options.Client().
		ApplyURI(mongoURI).
		SetServerSelectionTimeout(2 * time.Second).
		SetConnectTimeout(2 * time.Second)

	client, err := mongo.Connect(context.Background(), clientOpts)
	if err != nil {
		marcarMongoOnline(false)
		return err
	}

	pingCtx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
	defer cancel()

	if err := client.Ping(pingCtx, nil); err != nil {
		_ = client.Disconnect(context.Background())
		marcarMongoOnline(false)
		return err
	}

	mongoMu.Lock()
	mongoClient = client
	mongoOnline = true
	mongoMu.Unlock()

	log.Println("[MODULO-C] Conexión a MongoDB Atlas establecida correctamente")
	asegurarIndicesParticiones()
	precargarCacheDesdeMongo()
	return nil
}

func mongoDisponible(ctx context.Context) bool {
	client := getMongoClient()
	if client == nil {
		marcarMongoOnline(false)
		return false
	}
	ok := client.Ping(ctx, nil) == nil
	marcarMongoOnline(ok)
	return ok
}

// bucleSincronizacion corre en segundo plano cada 5 s:
// 1. Verifica/restablece la conexión con MongoDB Atlas.
// 2. Si hay eventos en cola:pendientes_mongo, los extrae atómicamente con RPOP
//    (evitando duplicados entre réplicas) y los persiste en su partición en Atlas.
func bucleSincronizacion() {
	ticker := time.NewTicker(5 * time.Second)
	defer ticker.Stop()

	for range ticker.C {
		client := getMongoClient()
		if client == nil {
			if err := intentarConectarMongo(); err != nil {
				continue
			}
			client = getMongoClient()
		}

		pingCtx, cancelPing := context.WithTimeout(context.Background(), 2*time.Second)
		errPing := client.Ping(pingCtx, nil)
		cancelPing()
		if errPing != nil {
			if estaMongoOnline() {
				log.Printf("[MODULO-C] Se perdió conexión con MongoDB Atlas (%v). Modo contingencia Redis activo.", errPing)
			}
			marcarMongoOnline(false)
			continue
		}

		if !estaMongoOnline() {
			log.Println("[MODULO-C] Conexión con MongoDB Atlas recuperada.")
			marcarMongoOnline(true)
			asegurarIndicesParticiones()
		}

		if redisClient == nil {
			continue
		}

		ctxCheck, cancelCheck := context.WithTimeout(context.Background(), 2*time.Second)
		pendientes := contarListaRedis(ctxCheck, redisKeyPendientes)
		cancelCheck()
		if pendientes == 0 {
			continue
		}

		sincronizados := 0

		for i := 0; i < 100; i++ {
			popCtx, cancelPop := context.WithTimeout(context.Background(), 2*time.Second)
			raw, err := redisClient.RPop(popCtx, redisKeyPendientes).Result()
			cancelPop()
			if errors.Is(err, redis.Nil) {
				break
			}
			if err != nil {
				log.Printf("[MODULO-C] Error leyendo cola Redis en sincronización: %v", err)
				break
			}

			var reg RegistroAuditoria
			if err := json.Unmarshal([]byte(raw), &reg); err != nil {
				log.Printf("[MODULO-C] Evento corrupto descartado de cola Redis: %v", err)
				continue
			}

			if reg.ShardKey == "" {
				reg.ShardKey = claveParticion(reg)
			}
			if reg.Particion == "" {
				reg.Particion = nombreParticion(indiceParticion(reg.ShardKey))
			}

			insCtx, cancelIns := context.WithTimeout(context.Background(), 3*time.Second)
			_, err = client.Database(dbName).Collection(reg.Particion).InsertOne(insCtx, reg)
			cancelIns()
			if err != nil {
				// Si se volvió a caer internet a mitad del envío, reencolamos para no perder el evento.
				pushCtx, cancelPush := context.WithTimeout(context.Background(), 2*time.Second)
				_ = redisClient.RPush(pushCtx, redisKeyPendientes, raw).Err()
				cancelPush()
				marcarMongoOnline(false)
				log.Printf("[MODULO-C] Sincronización interrumpida (%v); evento devuelto a cola Redis.", err)
				break
			}
			sincronizados++
		}

		if sincronizados > 0 {
			log.Printf("[MODULO-C] Sincronización offline->Atlas completada: %d evento(s) enviados a MongoDB Atlas.", sincronizados)
		}
	}
}

// ===================== Particionamiento lógico =====================
//
// Las auditorías se distribuyen entre N colecciones (auditorias_p0 … auditorias_pN-1)
// usando particionamiento por HASH: particion = FNV-1a(shard_key) mod N.
// El módulo C actúa como "router" (similar a mongos): las escrituras van a una sola
// partición y las lecturas se resuelven por consulta dirigida (si se conoce la clave)
// o por scatter-gather sobre todas las particiones.

func nombreParticion(i int) string {
	return fmt.Sprintf("%s_p%d", colName, i)
}

func nombresParticiones() []string {
	nombres := make([]string, numParticiones)
	for i := range nombres {
		nombres[i] = nombreParticion(i)
	}
	return nombres
}

// esTransaccionReal indica si el ID corresponde a un UUID generado por el Módulo B.
// Los eventos sin transacción (N/A, ERROR-RED, FALLIDA-SIN-ID) no deben usarse como
// clave porque concentrarían todos los fallos en una misma partición (hotspot).
func esTransaccionReal(id string) bool {
	return len(id) == 36 && strings.Count(id, "-") == 4
}

// claveParticion elige la shard key: el UUID de la transacción si existe; si no,
// el hash SHA-256 del evento, que es único por payload y reparte uniformemente.
func claveParticion(r RegistroAuditoria) string {
	if esTransaccionReal(r.TransaccionID) {
		return r.TransaccionID
	}
	return r.HashOperacion
}

func indiceParticion(clave string) int {
	h := fnv.New32a()
	h.Write([]byte(clave))
	return int(h.Sum32() % uint32(numParticiones))
}

func asegurarIndicesParticiones() {
	mongoMu.Lock()
	if indicesCreados || mongoClient == nil {
		mongoMu.Unlock()
		return
	}
	client := mongoClient
	mongoMu.Unlock()

	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	modelos := []mongo.IndexModel{
		{Keys: bson.D{{Key: "timestamp_llegada", Value: -1}}},
		{Keys: bson.D{{Key: "transaccion_id", Value: 1}}},
		{Keys: bson.D{{Key: "shard_key", Value: 1}}},
	}
	todosOk := true
	for _, nombre := range nombresParticiones() {
		if _, err := client.Database(dbName).Collection(nombre).Indexes().CreateMany(ctx, modelos); err != nil {
			log.Printf("[MODULO-C] Aviso: no se pudieron crear índices en %s: %v", nombre, err)
			todosOk = false
		}
	}
	if todosOk {
		mongoMu.Lock()
		indicesCreados = true
		mongoMu.Unlock()
		log.Printf("[MODULO-C] Particionamiento lógico activo: %d particiones por HASH (%s_p0 … %s_p%d)",
			numParticiones, colName, colName, numParticiones-1)
	}
}

// guardarAuditoria intenta persistir en MongoDB Atlas (actualizando caché Redis).
// Si Atlas no está disponible (p. ej. sin internet), guarda en caché Redis + cola offline.
func guardarAuditoria(registro *RegistroAuditoria) (string, error) {
	registro.ShardKey = claveParticion(*registro)
	registro.Particion = nombreParticion(indiceParticion(registro.ShardKey))

	if estaMongoOnline() {
		client := getMongoClient()
		ctx, cancel := context.WithTimeout(context.Background(), 1500*time.Millisecond)
		_, err := client.Database(dbName).Collection(registro.Particion).InsertOne(ctx, registro)
		cancel()
		if err == nil {
			if errCache := guardarEnCacheRedis(*registro); errCache != nil {
				log.Printf("[MODULO-C] Aviso: guardado en Atlas pero falló actualización de caché Redis: %v", errCache)
			}
			log.Printf("[MODULO-C] Evento de auditoría insertado en %s (MongoDB Atlas + caché Redis).", registro.Particion)
			return "mongodb_atlas", nil
		}
		marcarMongoOnline(false)
		log.Printf("[MODULO-C] MongoDB Atlas inaccesible (%v). Activando contingencia rápida en Redis local...", err)
	}

	if errRedis := guardarEnContingenciaRedis(*registro); errRedis != nil {
		return "", fmt.Errorf("fallo en MongoDB Atlas y en caché Redis: %w", errRedis)
	}
	log.Printf("[MODULO-C] Evento guardado en caché Redis y encolado para sincronización (destino=%s).", registro.Particion)
	return "cache_local_pendiente", nil
}

// consultarParticiones ejecuta la misma consulta en paralelo sobre varias colecciones,
// une los resultados y los ordena por fecha descendente (scatter-gather).
func consultarParticiones(ctx context.Context, nombres []string, filtro bson.D, limite int64) ([]RegistroAuditoria, int) {
	if !estaMongoOnline() {
		return nil, len(nombres)
	}
	client := getMongoClient()
	if client == nil {
		return nil, len(nombres)
	}

	var (
		mu       sync.Mutex
		wg       sync.WaitGroup
		todos    = make([]RegistroAuditoria, 0)
		fallidas int
	)
	opts := options.Find().
		SetSort(bson.D{{Key: "timestamp_llegada", Value: -1}}).
		SetLimit(limite)

	for _, nombre := range nombres {
		wg.Add(1)
		go func(nombre string) {
			defer wg.Done()
			cursor, err := client.Database(dbName).Collection(nombre).Find(ctx, filtro, opts)
			if err != nil {
				log.Printf("[MODULO-C] Error consultando partición %s: %v", nombre, err)
				mu.Lock()
				fallidas++
				mu.Unlock()
				return
			}
			defer cursor.Close(ctx)

			parcial := make([]RegistroAuditoria, 0)
			if err := cursor.All(ctx, &parcial); err != nil {
				log.Printf("[MODULO-C] Error decodificando partición %s: %v", nombre, err)
				mu.Lock()
				fallidas++
				mu.Unlock()
				return
			}
			for i := range parcial {
				if parcial[i].Particion == "" {
					parcial[i].Particion = nombre
				}
			}
			mu.Lock()
			todos = append(todos, parcial...)
			mu.Unlock()
		}(nombre)
	}
	wg.Wait()

	sort.Slice(todos, func(i, j int) bool {
		return todos[i].TimestampLlegada.After(todos[j].TimestampLlegada)
	})
	if int64(len(todos)) > limite {
		todos = todos[:limite]
	}
	return todos, fallidas
}

// ===================================================================

func calcularHash(data []byte) string {
	sum := sha256.Sum256(data)
	return fmt.Sprintf("%x", sum)
}

func extraerIP(r *http.Request) string {
	if ip := r.Header.Get("X-Forwarded-For"); ip != "" {
		return ip
	}
	if ip := r.Header.Get("X-Real-IP"); ip != "" {
		return ip
	}
	return r.RemoteAddr
}

func limpiarTexto(val string, fallback string) string {
	v := strings.TrimSpace(val)
	if v == "" || v == "<nil>" || v == "undefined" {
		return fallback
	}
	return v
}

func responderJSON(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(body)
}

func handlerAuditoria(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		responderJSON(w, http.StatusMethodNotAllowed, map[string]string{
			"error": "método no permitido",
		})
		return
	}

	rawBody, err := io.ReadAll(r.Body)
	if err != nil {
		responderJSON(w, http.StatusBadRequest, map[string]string{
			"error": "no se pudo leer el cuerpo de la petición",
		})
		return
	}
	defer r.Body.Close()

	// Deserializar payload
	var payload AuditoriaPayload
	if err := json.Unmarshal(rawBody, &payload); err != nil {
		// Si llega un JSON inválido, también lo registramos en MongoDB / caché Redis
		_, _ = guardarAuditoria(&RegistroAuditoria{
			TransaccionID:    "N/A",
			HashOperacion:    calcularHash(rawBody),
			TimestampLlegada: time.Now().UTC(),
			IPOrigen:         extraerIP(r),
			CuentaOrigen:     "N/A",
			CuentaDestino:    "N/A",
			Monto:            "N/A",
			Moneda:           "N/A",
			Descripcion:      string(rawBody),
			Estado:           "ERROR_JSON_INVALIDO",
			DetalleError:     err.Error(),
			NodoAuditoria:    nodeID,
		})
		responderJSON(w, http.StatusBadRequest, map[string]string{
			"error": "JSON inválido: " + err.Error(),
		})
		return
	}

	montoStr := "N/A"
	if payload.Monto != nil {
		montoStr = limpiarTexto(fmt.Sprintf("%v", payload.Monto), "N/A")
	}

	registro := RegistroAuditoria{
		TransaccionID:    limpiarTexto(payload.TransaccionID, "N/A"),
		HashOperacion:    calcularHash(rawBody),
		TimestampLlegada: time.Now().UTC(),
		IPOrigen:         extraerIP(r),
		CuentaOrigen:     limpiarTexto(payload.CuentaOrigen, "N/A"),
		CuentaDestino:    limpiarTexto(payload.CuentaDestino, "N/A"),
		Monto:            montoStr,
		Moneda:           limpiarTexto(payload.Moneda, "N/A"),
		Descripcion:      limpiarTexto(payload.Descripcion, "Sin descripción"),
		Estado:           limpiarTexto(payload.Estado, "AUDITADO"),
		DetalleError:     payload.DetalleError,
		NodoGateway:      payload.NodoGateway,
		NodoDominio:      payload.NodoDominio,
		NodoAuditoria:    nodeID,
	}

	// Persistir en MongoDB Atlas o en caché Redis de contingencia si no hay internet
	modo, err := guardarAuditoria(&registro)
	if err != nil {
		log.Printf("[MODULO-C] Error guardando auditoría (Atlas y Redis fallaron): %v", err)
		responderJSON(w, http.StatusServiceUnavailable, map[string]string{
			"error": "no se pudo guardar la auditoría ni en MongoDB Atlas ni en caché local",
		})
		return
	}

	log.Printf("[MODULO-C] Auditoría guardada | modo=%s | tx_id=%s | particion=%s | hash=%s | ip=%s",
		modo, registro.TransaccionID, registro.Particion, registro.HashOperacion, registro.IPOrigen)

	responderJSON(w, http.StatusCreated, map[string]string{
		"status":         "ok",
		"mensaje":        "auditoría registrada correctamente",
		"modo":           modo,
		"transaccion_id": registro.TransaccionID,
		"hash":           registro.HashOperacion,
		"particion":      registro.Particion,
	})
}

// Verificar salud del servicio: operativo (200) si Atlas o Redis están disponibles.
func handlerHealth(w http.ResponseWriter, r *http.Request) {
	mongoCtx, cancelMongo := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancelMongo()
	mongoOk := mongoDisponible(mongoCtx)

	redisCtx, cancelRedis := context.WithTimeout(context.Background(), 1*time.Second)
	defer cancelRedis()
	redisOk := redisDisponible(redisCtx)
	pendientes := contarListaRedis(redisCtx, redisKeyPendientes)

	if !mongoOk && !redisOk {
		responderJSON(w, http.StatusServiceUnavailable, map[string]any{
			"status":   "error",
			"servicio": "modulo-c",
			"db":       "MongoDB Atlas no disponible",
			"cache":    "Redis no disponible",
		})
		return
	}

	if !mongoOk {
		responderJSON(w, http.StatusOK, map[string]any{
			"status":          "degraded",
			"servicio":        "modulo-c",
			"db":              "MongoDB Atlas desconectado (contingencia Redis activa)",
			"cache":           "Redis conectado",
			"pendientes_sync": pendientes,
		})
		return
	}

	cacheMsg := "Redis conectado"
	if !redisOk {
		cacheMsg = "Redis desconectado"
	}
	responderJSON(w, http.StatusOK, map[string]any{
		"status":          "ok",
		"servicio":        "modulo-c",
		"db":              "MongoDB Atlas conectado",
		"cache":           cacheMsg,
		"pendientes_sync": pendientes,
	})
}

func handlerMonitor(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), 3*time.Second)
	defer cancel()

	redisOk := redisDisponible(ctx)
	pendientes := contarListaRedis(ctx, redisKeyPendientes)

	client := getMongoClient()
	if client == nil {
		responderJSON(w, http.StatusOK, map[string]any{
			"online":             false,
			"cache_redis_online": redisOk,
			"pendientes_sync":    pendientes,
		})
		return
	}

	var hello struct {
		SetName         string             `bson:"setName"`
		Primary         string             `bson:"primary"`
		Hosts           []string           `bson:"hosts"`
		Passives        []string           `bson:"passives"`
		Arbiters        []string           `bson:"arbiters"`
		ElectionID      primitive.ObjectID `bson:"electionId"`
		Message         string             `bson:"msg"`
		WritablePrimary bool               `bson:"isWritablePrimary"`
	}
	err := client.Database("admin").RunCommand(ctx, bson.D{{Key: "hello", Value: 1}}).Decode(&hello)
	if err != nil {
		responderJSON(w, http.StatusOK, map[string]any{
			"online":             false,
			"cache_redis_online": redisOk,
			"pendientes_sync":    pendientes,
		})
		return
	}
	tipo := "Instancia única"
	switch {
	case hello.Message == "isdbgrid":
		tipo = "Clúster fragmentado"
	case hello.SetName != "":
		tipo = "Replica set"
	}
	election := ""
	if !hello.ElectionID.IsZero() {
		election = hello.ElectionID.Hex()
	}
	responderJSON(w, http.StatusOK, map[string]any{
		"online":             true,
		"tipo":               tipo,
		"set":                hello.SetName,
		"primario":           hello.Primary,
		"miembros":           append(append(hello.Hosts, hello.Passives...), hello.Arbiters...),
		"eleccion":           election,
		"escribible":         hello.WritablePrimary,
		"particiones":        numParticiones,
		"cache_redis_online": redisOk,
		"pendientes_sync":    pendientes,
	})
}

// GET /auditorias                     -> últimas 20 auditorías (Atlas o fallback automático a caché Redis)
// GET /auditorias?transaccion_id=UUID -> consulta dirigida a una partición (o caché Redis sin internet)
func handlerListar(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		responderJSON(w, http.StatusMethodNotAllowed, map[string]string{
			"error": "método no permitido",
		})
		return
	}

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()

	tx := strings.TrimSpace(r.URL.Query().Get("transaccion_id"))
	destinos := nombresParticiones()
	filtro := bson.D{}
	if tx != "" {
		filtro = bson.D{{Key: "transaccion_id", Value: tx}}
		if esTransaccionReal(tx) {
			destinos = []string{nombreParticion(indiceParticion(tx))}
		}
	}
	destinos = append(destinos, colName)

	registros, fallidas := consultarParticiones(ctx, destinos, filtro, 20)
	if fallidas == len(destinos) {
		marcarMongoOnline(false)
		// Fallback automático a caché Redis local (modo sin internet)
		cached, errCache := leerCacheRedis(tx, 20)
		if errCache != nil {
			responderJSON(w, http.StatusServiceUnavailable, map[string]string{
				"error": "MongoDB Atlas y caché Redis no disponibles",
			})
			return
		}
		w.Header().Set("X-Data-Source", "redis-cache")
		responderJSON(w, http.StatusOK, cached)
		return
	}

	w.Header().Set("X-Data-Source", "mongodb-atlas")
	responderJSON(w, http.StatusOK, registros)
}

// GET /particiones -> distribución de documentos por partición (evidencia del particionamiento).
func handlerParticiones(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
	defer cancel()

	client := getMongoClient()
	if !estaMongoOnline() || client == nil {
		responderJSON(w, http.StatusServiceUnavailable, map[string]any{
			"error":           "MongoDB Atlas desconectado (operando con caché Redis)",
			"pendientes_sync": contarListaRedis(ctx, redisKeyPendientes),
		})
		return
	}

	type infoParticion struct {
		Coleccion  string  `json:"coleccion"`
		Documentos int64   `json:"documentos"`
		Porcentaje float64 `json:"porcentaje"`
	}

	nombres := nombresParticiones()
	resultado := make([]infoParticion, len(nombres))
	var total int64
	for i, nombre := range nombres {
		n, err := client.Database(dbName).Collection(nombre).EstimatedDocumentCount(ctx)
		if err != nil {
			log.Printf("[MODULO-C] Error contando partición %s: %v", nombre, err)
			n = -1
		} else {
			total += n
		}
		resultado[i] = infoParticion{Coleccion: nombre, Documentos: n}
	}
	for i := range resultado {
		if total > 0 && resultado[i].Documentos > 0 {
			resultado[i].Porcentaje = float64(resultado[i].Documentos) * 100 / float64(total)
		}
	}
	legado, _ := client.Database(dbName).Collection(colName).EstimatedDocumentCount(ctx)

	responderJSON(w, http.StatusOK, map[string]any{
		"estrategia":      "HASH (FNV-1a sobre shard_key) mod N",
		"shard_key":       "transaccion_id (UUID) o hash_operacion si el evento no tiene transacción",
		"num_particiones": numParticiones,
		"total":           total,
		"particiones":     resultado,
		"legado_sin_particionar": map[string]any{
			"coleccion": colName, "documentos": legado,
		},
	})
}

// GET /cache -> estado de la caché local Redis y de la cola de sincronización offline.
func handlerCache(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), 3*time.Second)
	defer cancel()

	mongoOk := mongoDisponible(ctx)
	redisOk := redisDisponible(ctx)
	enCache := contarListaRedis(ctx, redisKeyCache)
	pendientes := contarListaRedis(ctx, redisKeyPendientes)

	modo := "normal (MongoDB Atlas + Cache Redis)"
	if !mongoOk && redisOk {
		modo = "contingencia_offline (Solo Redis - sincronizacion automatica al recuperar internet)"
	} else if !mongoOk && !redisOk {
		modo = "sin_almacenamiento"
	}

	responderJSON(w, http.StatusOK, map[string]any{
		"modo_actual":            modo,
		"mongo_online":           mongoOk,
		"redis_online":           redisOk,
		"cache_lectura_actual":   enCache,
		"cache_lectura_maximo":   cacheMaxItems,
		"cola_pendientes_actual": pendientes,
		"cola_pendientes_maximo": colaMaxItems,
		"nodo_auditoria":         nodeID,
	})
}

func main() {
	log.Println("[MODULO-C] Iniciando Servicio de Auditoría...")

	// 1. Conectar a Redis local (caché compartida y cola de contingencia)
	conectarRedis()

	// 2. Intentar conectar a MongoDB Atlas (sin abortar si arranca sin internet)
	if err := intentarConectarMongo(); err != nil {
		log.Printf("[MODULO-C] Aviso: MongoDB Atlas no disponible al arrancar (%v). Operando en modo contingencia con Redis local.", err)
	}

	// 3. Goroutine de reconexión y sincronización automática offline -> Atlas cada 5 segundos
	go bucleSincronizacion()

	// Registrar rutas
	mux := http.NewServeMux()
	mux.HandleFunc("/auditoria", handlerAuditoria)     // POST - recibe desde Módulo A
	mux.HandleFunc("/auditorias", handlerListar)       // GET  - lista trazas (Atlas o caché Redis)
	mux.HandleFunc("/particiones", handlerParticiones) // GET  - distribución por partición
	mux.HandleFunc("/cache", handlerCache)             // GET  - estado de caché Redis y cola offline
	mux.HandleFunc("/health", handlerHealth)           // GET  - healthcheck
	mux.HandleFunc("/monitor", handlerMonitor)

	addr := "0.0.0.0:" + serverPort
	log.Printf("[MODULO-C] Escuchando en http://%s", addr)

	server := &http.Server{
		Addr: addr,
		Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("X-Node-Id", nodeID)
			mux.ServeHTTP(w, r)
		}),
		ReadTimeout:  10 * time.Second,
		WriteTimeout: 10 * time.Second,
	}

	if err := server.ListenAndServe(); err != nil {
		log.Fatalf("[MODULO-C] Error fatal del servidor: %v", err)
	}
}

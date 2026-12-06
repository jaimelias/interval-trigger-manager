# AGENTS.md

El proyecto es un sistema de gestión centralizada de triggers basados en intervalos de minutos u horas para **Google Apps Script (GAS) en entorno V8**.

## 1. Resumen de la Implementación

El proyecto actúa como un enrutador (Dispatcher) centralizado para gestionar ejecuciones programadas ("bots"). Resuelve la inexactitud de los triggers basados en tiempo fijo de GAS y evita el agotamiento de la cuota diaria de tiempo de ejecución mediante la evaluación matemática (Fail-Fast) antes de invocar APIs de Google.

## 2. Arquitectura Base

- **Centralización:** Solo existe un trigger intervalar en todo el proyecto de GAS, configurado manualmente por el usuario. Este punto de entrada central procesa todas las configuraciones de los bots.
- **Sistema de Doble Candado (Dual-Lock):**
- **Global (Concurrencia):** Utiliza un bloqueo a nivel de script al inicio del ciclo (con una espera máxima de 2 segundos). Evita colisiones si un ciclo de ejecución tarda más que la frecuencia de recurrencia.
- **Local (Idempotencia):** Utiliza las propiedades del script a nivel de cada bot. Registra una marca de tiempo futura de enfriamiento. Si el sistema despierta en la misma ventana de tiempo permitida, este candado asegura que la tarea no se ejecute dos veces.

## 3. Reglas Estrictas de Implementación

1. **Doble Candado Pre-Ejecución:** El candado local de idempotencia **SIEMPRE** debe establecerse *antes* de ejecutar la lógica del bot. Nunca después. Esto previene ejecuciones duplicadas si el proceso experimenta latencia o bloqueos.
2. **Aislamiento de Errores:** El fallo de un bot nunca debe detener la iteración global. Cada ejecución debe estar envuelta en un bloque de captura de errores individual. Los errores se registran con `console.error` y el ciclo continúa con el siguiente bot.
3. **Matemática de Tiempo (Fail-Fast):**
* La evaluación temporal debe ocurrir *antes* de revisar o escribir en las propiedades del script o solicitar bloqueos locales, para ahorrar cuota de ejecución.
* El motor debe usar `null` como comodín absoluto. Si los minutos, horas o días se configuran como `null`, la evaluación temporal para ese parámetro siempre es `true`.
* Las configuraciones de los bots se procesan desde un Objeto (`{}`), no un Array (`[]`). Las llaves del objeto son los identificadores únicos deterministas para los candados locales.


4. **Estándar de Fechas:**
* El estándar dicta que **Domingo es 0** y Lunes es 1 (rango 0-6).
* Dado que el formateo nativo de fechas subyacente (Java) devuelve 7 para el Domingo, la lógica interna **debe** transformar el 7 a 0 explícitamente para coincidir con la configuración ingresada por el usuario.


5. **Zona Horaria UTC:** El código asume y obliga a que la configuración del proyecto de GAS tenga la zona horaria en `UTC`. La implementación debe validar esto al instanciarse y arrojar un error crítico detallado si no se cumple. Los campos `minutes`, `hours` y `days` de todos los bots se interpretan exclusivamente en UTC; no hay zona horaria configurable por bot.

## 4. Estructura de Datos de Configuración

Cualquier configuración de bot generada debe cumplir exactamente con esta estructura y tipos de datos:

```javascript
{
    minutes: [28, 29], // Array de enteros (0-59) o null
    hours: [9],        // Array de enteros (0-23) o null
    days: [1, 2, 3, 4, 5], // Array de enteros (0-6) o null. 0 = Domingo.
    callback: myFunctionReference, // Referencia a la lógica a ejecutar
    minLockSeconds: 21600, // Entero > 0. Tiempo de enfriamiento en segundos tras una ejecución.
}

```

Las duraciones públicas se expresan en segundos: `minLockSeconds` usa 300 por defecto y debe ser un entero positivo; `save(key, value, expirationInSeconds)` usa 0 por defecto para no caducar. No se aceptan propiedades adicionales en la configuración de un bot.

## 5. Almacenamiento de Datos

- **save(key, value, expirationInSeconds):** acepta números finitos, strings, arrays y objetos planos. Reemplaza cualquier valor o lista anterior de la clave; la caducidad aplica al valor completo. No acepta `null` ni booleanos como valor principal.
- **append(key, item, expirationInSeconds):** crea o extiende una lista de objetos planos, con caducidad individual por elemento. La clave debe estar ausente, caducada o contener una lista creada con `append`; un valor activo guardado con `save`, incluso un array, produce un error. Usa 0 por defecto para no caducar.
- **get(key):** devuelve el valor de `save` con su tipo JSON original, o un array de los objetos no caducados de `append` (posiblemente vacío). Devuelve `null` si la clave no existe, ha caducado o contiene datos mal formados. Los strings se devuelven literalmente, sin intentar interpretar su contenido como JSON.
- **Validación JSON:** se permiten `null` y booleanos dentro de arrays y objetos. Se rechazan referencias circulares, `undefined`, funciones, símbolos, `BigInt`, números no finitos, instancias como `Date`, `Map` o clases, arrays con huecos o propiedades adicionales, y propiedades con getters/setters o no enumerables. Los objetos planos pueden tener prototipo `Object.prototype` o `null`.
- **Concurrencia:** las operaciones de escritura usan el bloqueo de script; si se invocan dentro de un callback del dispatcher, deben usar la misma instancia del manager.

Cada propiedad de datos contiene un sobre serializado con `JSON.stringify`. El campo obligatorio `kind` distingue los valores completos de las listas con caducidad por elemento:

```javascript
// save: expiresAt es null o una marca de tiempo en milisegundos.
{ kind: 'value', value: [1, 2, 3], expiresAt: null }

// append: la lista no caduca; cada objeto tiene su propia caducidad.
{ kind: 'list', value: [{ item: { id: 1 }, expiresAt: null }], expiresAt: null }
```

`get` y `append` comparten la validación de estos sobres. Un sobre inválido devuelve `null` en `get` y produce un error en `append`, sin modificar los datos almacenados.

## 6. Herramientas de Desarrollo

- **clearLocks:** elimina exclusivamente las propiedades del script que corresponden a los bloqueos locales del sistema.
- Use command `npm run build` to create GAS production build in `dist/IntervalTriggerManager.min.js`. Never edit `dist/IntervalTriggerManager.min.js` directly.

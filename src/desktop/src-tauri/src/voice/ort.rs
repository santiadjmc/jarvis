use std::ffi::{c_char, c_int, c_void, CStr, CString};
use std::path::Path;
use std::ptr;
use std::sync::OnceLock;

const API_VERSION: u32 = 17;
const IDX_GET_ERROR_MESSAGE: usize = 2;
const IDX_CREATE_ENV: usize = 3;
const IDX_CREATE_SESSION: usize = 7;
const IDX_RUN: usize = 9;
const IDX_CREATE_SESSION_OPTIONS: usize = 10;
const IDX_SET_GRAPH_OPTIMIZATION: usize = 23;
const IDX_SET_INTRA_THREADS: usize = 24;
const IDX_SET_INTER_THREADS: usize = 25;
const IDX_SESSION_INPUT_NAME: usize = 36;
const IDX_SESSION_OUTPUT_NAME: usize = 37;
const IDX_CREATE_TENSOR: usize = 49;
const IDX_TENSOR_DATA: usize = 51;
const IDX_SHAPE_COUNT: usize = 64;
const IDX_TENSOR_SHAPE: usize = 65;
const IDX_CPU_MEMORY_INFO: usize = 69;
const IDX_ALLOCATOR_FREE: usize = 76;
const IDX_DEFAULT_ALLOCATOR: usize = 78;
const IDX_RELEASE_ENV: usize = 92;
const IDX_RELEASE_STATUS: usize = 93;
const IDX_RELEASE_MEMORY_INFO: usize = 94;
const IDX_RELEASE_SESSION: usize = 95;
const IDX_RELEASE_VALUE: usize = 96;
const IDX_RELEASE_SHAPE: usize = 99;
const IDX_RELEASE_OPTIONS: usize = 100;
const ELEMENT_FLOAT: c_int = 1;
const OPTIMIZE_ALL: c_int = 99;
const ARENA_ALLOCATOR: c_int = 1;
const MEMORY_DEFAULT: c_int = 0;
const LOG_ERROR: c_int = 3;

type Status = *mut c_void;

#[repr(C)]
struct ApiBase {
    get_api: unsafe extern "C" fn(u32) -> *const *const c_void,
    version: unsafe extern "C" fn() -> *const c_char,
}

pub struct Ort {
    table: *const *const c_void,
    env: *mut c_void,
}

unsafe impl Send for Ort {}
unsafe impl Sync for Ort {}

static ORT: OnceLock<Result<Ort, String>> = OnceLock::new();

macro_rules! entry {
    ($self:expr, $idx:expr, $ty:ty) => {
        std::mem::transmute::<*const c_void, $ty>(*$self.table.add($idx))
    };
}

impl Ort {
    pub fn get() -> Result<&'static Ort, String> {
        ORT.get_or_init(Ort::load).as_ref().map_err(Clone::clone)
    }

    fn load() -> Result<Ort, String> {
        unsafe {
            let symbol = libc::dlsym(libc::RTLD_DEFAULT, c"OrtGetApiBase".as_ptr());
            if symbol.is_null() {
                return Err("the speech runtime does not expose onnxruntime".into());
            }
            let get_base: unsafe extern "C" fn() -> *const ApiBase = std::mem::transmute(symbol);
            let base = get_base();
            if base.is_null() {
                return Err("onnxruntime did not return its api".into());
            }
            let table = ((*base).get_api)(API_VERSION);
            if table.is_null() {
                return Err("onnxruntime is too old for the wake word model".into());
            }
            let mut ort = Ort {
                table,
                env: ptr::null_mut(),
            };
            type CreateEnv = unsafe extern "C" fn(c_int, *const c_char, *mut *mut c_void) -> Status;
            let create: CreateEnv = entry!(ort, IDX_CREATE_ENV, CreateEnv);
            let mut env = ptr::null_mut();
            let status = create(LOG_ERROR, c"jarvis-wake".as_ptr(), &mut env);
            ort.check(status)?;
            ort.env = env;
            Ok(ort)
        }
    }

    unsafe fn check(&self, status: Status) -> Result<(), String> {
        if status.is_null() {
            return Ok(());
        }
        type Message = unsafe extern "C" fn(Status) -> *const c_char;
        type Release = unsafe extern "C" fn(Status);
        let message: Message = entry!(self, IDX_GET_ERROR_MESSAGE, Message);
        let release: Release = entry!(self, IDX_RELEASE_STATUS, Release);
        let text = CStr::from_ptr(message(status))
            .to_string_lossy()
            .into_owned();
        release(status);
        Err(text)
    }

    pub fn session(&'static self, path: &Path, threads: i32) -> Result<OrtSession, String> {
        let file = CString::new(path.to_string_lossy().as_bytes()).map_err(|e| e.to_string())?;
        unsafe {
            type Options = unsafe extern "C" fn(*mut *mut c_void) -> Status;
            type SetInt = unsafe extern "C" fn(*mut c_void, c_int) -> Status;
            type Create = unsafe extern "C" fn(
                *mut c_void,
                *const c_char,
                *const c_void,
                *mut *mut c_void,
            ) -> Status;
            type ReleaseOptions = unsafe extern "C" fn(*mut c_void);
            let make_options: Options = entry!(self, IDX_CREATE_SESSION_OPTIONS, Options);
            let intra: SetInt = entry!(self, IDX_SET_INTRA_THREADS, SetInt);
            let inter: SetInt = entry!(self, IDX_SET_INTER_THREADS, SetInt);
            let optimize: SetInt = entry!(self, IDX_SET_GRAPH_OPTIMIZATION, SetInt);
            let create: Create = entry!(self, IDX_CREATE_SESSION, Create);
            let release_options: ReleaseOptions = entry!(self, IDX_RELEASE_OPTIONS, ReleaseOptions);
            let mut options = ptr::null_mut();
            self.check(make_options(&mut options))?;
            let configured = self
                .check(intra(options, threads))
                .and_then(|_| self.check(inter(options, 1)))
                .and_then(|_| self.check(optimize(options, OPTIMIZE_ALL)));
            let mut raw = ptr::null_mut();
            let created = configured
                .and_then(|_| self.check(create(self.env, file.as_ptr(), options, &mut raw)));
            release_options(options);
            created?;
            let names = self.names(raw);
            match names {
                Ok((input, output)) => Ok(OrtSession {
                    ort: self,
                    raw,
                    input,
                    output,
                }),
                Err(error) => {
                    let release: unsafe extern "C" fn(*mut c_void) =
                        entry!(self, IDX_RELEASE_SESSION, unsafe extern "C" fn(*mut c_void));
                    release(raw);
                    Err(error)
                }
            }
        }
    }

    unsafe fn names(&self, session: *mut c_void) -> Result<(CString, CString), String> {
        type Allocator = unsafe extern "C" fn(*mut *mut c_void) -> Status;
        type Name =
            unsafe extern "C" fn(*const c_void, usize, *mut c_void, *mut *mut c_char) -> Status;
        type Free = unsafe extern "C" fn(*mut c_void, *mut c_void) -> Status;
        let allocator: Allocator = entry!(self, IDX_DEFAULT_ALLOCATOR, Allocator);
        let input_name: Name = entry!(self, IDX_SESSION_INPUT_NAME, Name);
        let output_name: Name = entry!(self, IDX_SESSION_OUTPUT_NAME, Name);
        let free: Free = entry!(self, IDX_ALLOCATOR_FREE, Free);
        let mut alloc = ptr::null_mut();
        self.check(allocator(&mut alloc))?;
        let read = |function: Name| -> Result<CString, String> {
            let mut raw: *mut c_char = ptr::null_mut();
            self.check(function(session, 0, alloc, &mut raw))?;
            let owned = CStr::from_ptr(raw).to_owned();
            let released = free(alloc, raw as *mut c_void);
            self.check(released)?;
            Ok(owned)
        };
        let input = read(input_name)?;
        let output = read(output_name)?;
        Ok((input, output))
    }
}

pub struct OrtSession {
    ort: &'static Ort,
    raw: *mut c_void,
    input: CString,
    output: CString,
}

unsafe impl Send for OrtSession {}
unsafe impl Sync for OrtSession {}

impl OrtSession {
    pub fn run(&self, data: &mut [f32], shape: &[i64]) -> Result<Vec<f32>, String> {
        let ort = self.ort;
        unsafe {
            type MemoryInfo = unsafe extern "C" fn(c_int, c_int, *mut *mut c_void) -> Status;
            type Tensor = unsafe extern "C" fn(
                *const c_void,
                *mut c_void,
                usize,
                *const i64,
                usize,
                c_int,
                *mut *mut c_void,
            ) -> Status;
            type Run = unsafe extern "C" fn(
                *mut c_void,
                *const c_void,
                *const *const c_char,
                *const *const c_void,
                usize,
                *const *const c_char,
                usize,
                *mut *mut c_void,
            ) -> Status;
            type Data = unsafe extern "C" fn(*mut c_void, *mut *mut c_void) -> Status;
            type ShapeOf = unsafe extern "C" fn(*const c_void, *mut *mut c_void) -> Status;
            type Count = unsafe extern "C" fn(*const c_void, *mut usize) -> Status;
            type Release = unsafe extern "C" fn(*mut c_void);
            let memory_info: MemoryInfo = entry!(ort, IDX_CPU_MEMORY_INFO, MemoryInfo);
            let make_tensor: Tensor = entry!(ort, IDX_CREATE_TENSOR, Tensor);
            let run: Run = entry!(ort, IDX_RUN, Run);
            let tensor_data: Data = entry!(ort, IDX_TENSOR_DATA, Data);
            let tensor_shape: ShapeOf = entry!(ort, IDX_TENSOR_SHAPE, ShapeOf);
            let element_count: Count = entry!(ort, IDX_SHAPE_COUNT, Count);
            let release_value: Release = entry!(ort, IDX_RELEASE_VALUE, Release);
            let release_info: Release = entry!(ort, IDX_RELEASE_MEMORY_INFO, Release);
            let release_shape: Release = entry!(ort, IDX_RELEASE_SHAPE, Release);

            let mut info = ptr::null_mut();
            ort.check(memory_info(ARENA_ALLOCATOR, MEMORY_DEFAULT, &mut info))?;
            let mut input = ptr::null_mut();
            let made = make_tensor(
                info,
                data.as_mut_ptr() as *mut c_void,
                std::mem::size_of_val(data),
                shape.as_ptr(),
                shape.len(),
                ELEMENT_FLOAT,
                &mut input,
            );
            release_info(info);
            ort.check(made)?;
            let input_names = [self.input.as_ptr()];
            let output_names = [self.output.as_ptr()];
            let inputs = [input as *const c_void];
            let mut output = ptr::null_mut();
            let ran = run(
                self.raw,
                ptr::null(),
                input_names.as_ptr(),
                inputs.as_ptr(),
                1,
                output_names.as_ptr(),
                1,
                &mut output,
            );
            release_value(input);
            ort.check(ran)?;
            let read = (|| -> Result<Vec<f32>, String> {
                let mut raw = ptr::null_mut();
                ort.check(tensor_data(output, &mut raw))?;
                let mut shape_info = ptr::null_mut();
                ort.check(tensor_shape(output, &mut shape_info))?;
                let mut count = 0usize;
                let counted = ort.check(element_count(shape_info, &mut count));
                release_shape(shape_info);
                counted?;
                Ok(std::slice::from_raw_parts(raw as *const f32, count).to_vec())
            })();
            release_value(output);
            read
        }
    }
}

impl Drop for OrtSession {
    fn drop(&mut self) {
        unsafe {
            let release: unsafe extern "C" fn(*mut c_void) = entry!(
                self.ort,
                IDX_RELEASE_SESSION,
                unsafe extern "C" fn(*mut c_void)
            );
            release(self.raw);
        }
    }
}

impl Drop for Ort {
    fn drop(&mut self) {
        if self.env.is_null() {
            return;
        }
        unsafe {
            let release: unsafe extern "C" fn(*mut c_void) =
                entry!(self, IDX_RELEASE_ENV, unsafe extern "C" fn(*mut c_void));
            release(self.env);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_runtime_shipped_with_the_speech_engine_answers() {
        let ort = Ort::get().expect("onnxruntime is linked through sherpa-onnx");
        assert!(!ort.table.is_null());
    }

    #[test]
    fn a_missing_model_is_an_error_not_a_crash() {
        let ort = Ort::get().unwrap();
        let error = ort
            .session(Path::new("/nonexistent/model.onnx"), 1)
            .err()
            .unwrap();
        assert!(!error.is_empty());
    }
}

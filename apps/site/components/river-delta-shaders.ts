// Both renderers scale the added sunlight while preserving the shaded areas.
export const SUNLIGHT_STRENGTH = 0.7;

export const landscapeVertex = `#version 300 es
precision highp float;
uniform vec4 frame;
out vec2 uv;
void main() {
  vec2 corner = vec2((gl_VertexID<<1)&2, gl_VertexID&2);
  gl_Position = vec4(corner*2.-1., 0., 1.);
  uv = frame.xy+vec2(corner.x, 1.-corner.y)*frame.zw;
}`;

export const landscapeFragment = `#version 300 es
precision highp float;
in vec2 uv;
uniform sampler2D art, channels, grain;
uniform float cycle;
uniform float lightTime;
out vec4 color;
const float tau = 6.28318530718;
const vec2 size = vec2(2062., 763.);
const vec3 luma = vec3(.25, .65, .10);
float noise(vec2 p) {
  vec2 ip = floor(p), f = fract(p);
  f = f*f*(3.-2.*f);
  return textureLod(grain, (ip+f+.5)/256., 0.).r;
}
vec2 orbit(float t) {return vec2(cos(t), sin(t));}
vec3 pigment(vec2 p) {return texture(art, p/size, -.38).rgb;}
vec3 soft(vec2 p, float level) {
  // Use the actual decoded texture width. A srcset image's naturalWidth is density-corrected.
  float bias = log2(float(textureSize(art, 0).x) / size.x);
  return textureLod(art, p / size, level + bias).rgb;
}

// A two-phase flow carries the fine paint texture through the river. The
// low-frequency colour stays local so water never washes across a bank.
vec3 current(vec2 p, vec3 base, vec3 route, float wet, float t) {
  vec2 dir = route.xy*2.-1.;
  vec2 crossStream = vec2(-dir.y, dir.x);
  float lane = noise(p*vec2(.008, .02)+3.8);
  float speed = (.48+.52*route.z)*(.85+.3*lane);
  float phase = cycle*10.+.55*noise(p*.006)+lane*.17;
  vec2 age = fract(phase+vec2(0., .5))-.5;
  float blend = smoothstep(.0, .5, abs(age.x));
  vec2 stepV = dir*54.*speed;
  float chop = noise(p*vec2(.046, .12)+orbit(3.*t+p.y*.023)*.86);
  vec2 ca = p-stepV*age.x+crossStream*(chop-.5)*3.;
  vec2 cb = p-stepV*age.y+crossStream*(chop-.5)*3.;
  vec3 moving = mix(pigment(ca), pigment(cb), blend);
  vec3 tint = mix(soft(ca, 3.4), soft(cb, 3.4), blend);
  vec3 water = moving+(soft(p, 3.4)-tint)*.83;
  // Broken highlights follow the high ridges on the moving impasto.
  float ridge = dot(moving-tint, luma);
  float flash = smoothstep(.48, .92, noise(p*vec2(.016, .054)+orbit(2.*t)*1.55));
  float glint = smoothstep(.025, .19, ridge+.055*(chop-.5))*flash;
  water+=vec3(.49, .55, .53)*glint;
  water*=1.+(chop-.48)*.075;
  return mix(base, water, wet);
}

// Flexible strokes share a broad gust. Their shorter tips react to smaller
// eddies with a phase lag, so adjacent clusters do not rock in lockstep.
vec3 canopy(vec2 p, float water, float t, float force) {
  float wave = p.x*.0082+p.y*.0052;
  float gust = sin(wave-2.*t+.7*sin(p.y*.014+t));
  float bend = sin(.009*p.x-.018*p.y-3.*t+.9*gust);
  float eddy = noise(p*.016+orbit(t)*1.18)*2.-1.;
  float leaves = noise(p*vec2(.036, .05)+orbit(2.*t)*.47)*2.-1.;
  float flex = .39+.78*noise(p*vec2(.006, .008));
  vec2 tip = vec2(10.*gust+5.6*bend+eddy*4., -3.9*gust+4.6*bend+3.7*eddy);
  tip+=vec2(1.6, 1.05)*leaves*sin(wave+5.*t);
  vec2 edge = smoothstep(vec2(0.), vec2(32., 20.), min(p, size-p));
  tip*=force*flex*(1.-water)*edge;
  vec3 b = pigment(p-tip);
  float angle = gust*.075+eddy*.085+bend*.04;
  float grainLight = dot(b-soft(p-tip, 2.5), luma);
  b*=1.+force*(1.-water)*angle;
  b+=force*(1.-water)*max(0., grainLight)*max(0., angle)*vec3(1.5, 1.18, .72);
  return b;
}

// Interpolate between different regions of the noise texture so shafts of
// light can appear and dissolve locally instead of orbiting as one group.
float shadow(vec2 p, float age) {
  vec2 stride = vec2(37., 71.);
  vec2 field = p + mod(floor(age), 256.) * stride;
  // Preserve contrast as one pattern dissolves into the next.
  float blend = smoothstep(0., 1., fract(age));
  float value = mix(noise(field), noise(field + stride), blend);
  return .5 + (value - .5) * inversesqrt(1. - 2. * blend * (1. - blend));
}

vec3 sun(vec2 p, vec3 b, float t, float wet) {
  vec2 sky = vec2(p.x+.56*p.y, p.y-.15*p.x);
  vec2 breeze = vec2(noise(p * .006 + vec2(.11, .07) * t),
                     noise(p * .009 + vec2(-.07, .13) * t + 49.)) - .5;
  float n = shadow(sky * vec2(.0044, .0036) + vec2(-.22, .045) * t + .46 * breeze, .117 * t);
  float m = shadow(sky * vec2(.012, .009) + vec2(.18, -.28) * t + .65 * breeze.yx + 11., .203 * t + .37);
  float f = shadow(sky * vec2(.034, .02) + vec2(-.64, -.16) * t + .94 * breeze + 73., .352 * t + .73);
  float cover = n*.48 + m*.36 + f*.16;
  float light = smoothstep(.39, .65, cover);
  float clear = smoothstep(.50, .71, cover);
  float gold = dot(b, vec3(.52, .44, .04));
  float relief = dot(soft(p+vec2(1.5, 2.), 1.)-soft(p-vec2(1.5, 2.), 1.), luma);
  float peak = smoothstep(-.02, .12, relief);
  vec3 warm = vec3(1., .80, .32);
  vec3 radiance = b*mix(vec3(.78, .84, .93), vec3(1.30, 1.20, 1.03), light);
  // Warm light needs an additive component to be visible on the deep green banks.
  radiance += warm * (.16 + .10 * gold) * clear;
  radiance+=warm*peak*light*light*(.041+.13*gold);
  radiance+=vec3(.06, .11, .12)*wet*peak*clear;
  return min(radiance, mix(b, radiance, ${SUNLIGHT_STRENGTH}));
}
void main() {
  vec2 p = uv*size;
  float t = tau*cycle;
  vec3 route = texture(channels, uv).rgb;
  vec3 local = soft(p, 3.25);
  float blue = local.b-dot(local.rg, vec2(.27, .73));
  float wet = smoothstep(.03, .81, route.z)*smoothstep(-.109, .115, blue);
  vec3 b = canopy(p, wet, t, .20);
  if (wet > .002) b = current(p, b, route, wet * .98, t);
  color = vec4(sun(p, b, lightTime, wet), 1.);
}`;

// Curved, independently tumbling petals. Each starts near a pink or gold
// patch in the painting. Perspective changes as they turn in the breeze.
export const particleVertex = `#version 300 es
precision highp float;
uniform vec4 frame;
uniform float cycle;
uniform bool petals;
uniform float petalScale;
out vec2 local;
out vec4 tint;
const float tau = 6.28318530718;
float random(float value) {return fract(sin(value*.137+3.38)*13671.19);}
void main() {
  int index = gl_InstanceID;
  float id = float(index);
  vec2 corners[6] = vec2[6](vec2(0, 0), vec2(1, 0), vec2(0, 1), vec2(1, 0), vec2(1, 1), vec2(0, 1));
  // Only the folded petals need a subdivided mesh. Each mote is a single quad.
  local = 2. * corners[gl_VertexID % 6] - 1.;
  float a = random(id+54.), b = random(id+312.), c = random(id+94.);
  // Stagger the first release across the branches, then repeat each flight.
  float seed = random(id+712.);
  float age = petals ? cycle - (mod(id*13., 32.) + seed)/32. : cycle + seed;
  float time = fract(age);
  float spin = tau*(time*2.+a);
  float opacity = step(0., age)*smoothstep(0., .12, time)*(1.-smoothstep(.77, 1., time));
  vec2 p, offset;
  if (petals) {
    int tile = gl_VertexID / 6;
    vec2 cell = vec2(tile % 4, tile / 4);
    local = (cell + corners[gl_VertexID % 6]) * .5 - 1.;
    vec2 root[8] = vec2[8](vec2(641., 348.), vec2(1359., 258.), vec2(981., 158.), vec2(543., 108.),
              vec2(156., 205.), vec2(74., 395.), vec2(1285., 315.), vec2(1546., 160.));
    p = root[index%8]+vec2((a-.5)*158., (b-.5)*115.);
    p+=vec2((485.+417.*b)*time, (190.+290.*a)*time);
    p+=vec2(34.*sin(spin)+14.*sin(spin*2.), 46.*cos(spin)+17.*sin(3.*spin+b*tau));
    float yaw = .43*sin(1.5*spin)+.20+.58*cos(spin+b*tau);
    float roll = spin*1.5+sin(spin);
    float height = local.y*.58;
    float z = .41*local.x*local.x+.15*local.y*local.y+.22*local.x*local.y;
    vec2 face = vec2(local.x, height*cos(roll)-z*sin(roll));
    float depth = height*sin(roll)+z*cos(roll);
    offset = mat2(cos(yaw), sin(yaw), -sin(yaw), cos(yaw))*face;
    offset *= petalScale * (3. + 7. * c) * 5. / (5. + depth);
    vec3 pigment = index%8<4 ? mix(vec3(1., .27, .76), vec3(1., .68, .83), a)
                            : mix(vec3(.78, .8, .25), vec3(1., .93, .65), a);
    tint = vec4(pigment*(.86+.17*cos(roll)+.12*local.y), opacity*(.58+.36*c));
  } else {
    p = vec2(a*2220.-230., b*870.-35.)+vec2(215., -123.)*time;
    p+=vec2(29.*sin(spin), 25.*cos(.5*spin+3.*a));
    offset = local*(2.5+c*c*9.);
    tint = vec4(1., .93, .66, opacity*(.46+.38*sin(spin*1.5)+.12*c));
  }
  vec2 v = ((p+offset)/vec2(2062., 763.)-frame.xy)/frame.zw;
  gl_Position = vec4(v.x*2.-1., 1.-v.y*2., 0., 1.);
}`;

export const particleFragment = `#version 300 es
precision highp float;
in vec4 tint;
in vec2 local;
uniform bool petals;
out vec4 color;
void main() {
  float rr = dot(local, local);
  float edge;
  if (petals) {
    float shape = rr+.27*local.x-.07*sin(11.*local.y+1.)*local.x;
    edge = 1.-smoothstep(.50, .97, shape);
  } else {
    edge = .89*exp(-19.*rr)+.18*exp(-3.9*rr);
  }
  color = vec4(tint.rgb, edge*tint.a);
}`;

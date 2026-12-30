const scriptDir = Qt.resolvedUrl("sh/").toString().replace("file://", "");
const configDir = "${APDATIFIER_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/apdatifier}/"
const cacheDir = "${APDATIFIER_CACHE_DIR:-${XDG_CACHE_HOME:-$HOME/.cache}/apdatifier}/"
const configFile = configDir + "config.conf"
const cacheFile = cacheDir + "updates.json"
const rulesFile = configDir + "rules.json"
const newsFile = cacheDir + "news.json"
const timestampFile = cacheDir + "lastCheck"

const procOpt = { stoppable: true }

function execute(command, callback, opt) {
    const component = Qt.createComponent("../ui/components/Shell.qml")
    if (component.status === Component.Ready) {
        const componentObject = component.createObject(root)
        if (componentObject) {
            if (opt && opt.stoppable) sts.proc = componentObject
            componentObject.exec(command, callback)
        } else {
            Error(1, "Failed to create executable DataSource object")
        }
    } else {
        Error(1, "Executable DataSource component not ready")
    }
}

const readFile = (file) => `[ -f "${file}" ] && cat "${file}"`
const writeFile = (data, redir, file) => `echo '${String(data).replace(/'/g, "'\\''")}' ${redir} "${file}"`
const saveTimestamp = () => execute(writeFile(Math.round(sts.lastCheck).toString(), '>', timestampFile))

const bash = (script, ...args) => scriptDir + script + ' ' + args.join(' ')
const shellArg = (value) => "'" + String(value).replace(/'/g, "'\\''") + "'"
const withProxy = (cmd) => cfg.proxyMode && cfg.proxyMode !== "off"
    ? bash('proxy', 'exec', '--', cmd)
    : cmd
const runInTerminal = (script, ...args) => {
    const selection = cfg.terminal || "kde-default"
    if (selection === "custom" && !String(cfg.terminalCommand || "").trim()) {
        Error(1, i18n("Set a custom terminal command in the widget settings."))
        return
    }
    const parts = [scriptDir + "terminal", selection]
    if (selection === "custom") parts.push(cfg.terminalCommand)
    parts.push(script, ...args)
    // kstart detaches the terminal so it survives plasmashell crashes/restarts;
    // stdout/stderr go to /dev/null: the dataengine pipes die right after kstart exits.
    const command = "kstart -- " + parts.map(shellArg).join(" ")
    execute("sh -c " + shellArg(command + " > /dev/null 2>&1"), (cmd, out, err, code) => {
        if (code) Error(code, err || i18n("Could not open the terminal"))
    })
    if (script === "upgrade") {
        runLater(5000, () => upgradeTimer.start())
        scheduler.stop()
        sts.busy = sts.upgrading = true
        sts.statusMsg = i18n("Upgrade in progress") + "..."
        sts.statusIco = cfg.ownIconsUI ? "toolbar_upgrade" : "akonadiconsole"
    }

}

function runLater(ms, fn) {
    const timer = Qt.createQmlObject('import QtQuick 2.0; Timer { repeat: false }', parent)
    timer.interval = ms
    timer.triggered.connect(() => {
         fn()
         timer.destroy()
    })
    timer.start()
}

const debug = true
function log(message) {
    if (debug) console.log("[" + new Date().getTime().toString() + "] "+ "APDATIFIER: " + message)
}

function Error(code, err) {
    if (err) {
        sts.errors = sts.errors.concat([{code: code, message: err.trim(), type: ""}])
        cfg.notifyErrors && notify.send("error", i18n("Exit code: ") + code, err.trim())
        setStatusBar()
        return true
    }
    return false
}

function handleError(code, err, type, onError) {
    if (code && err) {
        if (type === "aur") err = err.replace(/(https?:\/\/[^\s)?]+)\?[^\s)]+/g, '$1?…')
        sts.errors = sts.errors.concat([{code: code, message: err.trim(), type: type}])
        onError()
        return true
    }
    return false
}

function init() {
    execute(bash('init'), (cmd, out, err, code) => {
        if (Error(code, err)) return
        loadConfig()
    })

    function loadConfig() {
        execute(readFile(configFile), (cmd, out, err, code) => {
            if (Error(code, err)) return
            if (out) {
                const config = out.trim().split("\n")
                const convert = (key, value) => {
                    const type = typeof plasmoid.configuration[key]
                    if (type === "boolean") return value === "true"
                    if (type === "number") return Number(value)
                    return value
                }
                config.forEach(line => {
                    let match = line.match(/^(\w+)="([^"]*)"$/)
                    let value
                    if (match) {
                        value = match[2]
                    } else if ((match = line.match(/^(\w+)='((?:[^']|'\\'')*)'$/))) {
                        value = match[2].replace(/'\\''/g, "'")
                    }
                    if (match) {
                        if (typeof plasmoid.configuration[match[1]] === "object") return // skip font
                        plasmoid.configuration[match[1]] = convert(match[1], value)
                    }
                })
            }

            execute(readFile(timestampFile), (cmd, out, err, code) => {
                if (out) sts.lastCheck = parseInt(out.trim()) || 0
                loadCache()
            })
        })
    }

    function loadCache() {
        execute(readFile(cacheFile), (cmd, out, err, code) => {
            if (Error(code, err)) return
            if (out && validJSON(out, cacheFile)) cache = keys(JSON.parse(out.trim()))
            loadRules()
        })
    }

    function loadRules() {
        execute(readFile(rulesFile), (cmd, out, err, code) => {
            if (Error(code, err)) return
            if (out && validJSON(out, rulesFile)) plasmoid.configuration.rules = out
            loadNews()
        })
    }

    function loadNews() {
        execute(readFile(newsFile), (cmd, out, err, code) => {
            if (Error(code, err)) return
            if (out && validJSON(out, newsFile)) {
                const news = JSON.parse(out.trim())
                for (const article of news) addNewsItem(article)
            }

            onStartup()
        })
    }

    function onStartup() {
        sts.init = true
        checkDependencies()
        refreshListModel()
        upgradingState()
    }
}

function saveConfig() {
    if (saveTimer.running) return
    let config = ""
    Object.keys(cfg).forEach(key => {
        if (key.endsWith("Default")) {
            let name = key.slice(0, -7)
            if (typeof cfg[name] === "object" || name === "terminalCommand") return
            if (name === "proxyUrl" || name === "proxyNoProxy") {
                config += `${name}=${shellArg(String(cfg[name]).replace(/[\r\n]+/g, ""))}\n`
            } else {
                config += `${name}="${cfg[name]}"\n`
            }
        }
    })
    execute(`umask 077 && ${writeFile(config, ">", configFile)} && chmod 600 "${configFile}"`)
}

function checkDependencies() {
    execute(bash('utils', 'checkPkgs'), (cmd, out, err, code) => {
        if (Error(code, err)) return

        const output = out.split("\n")

        const [pacman, flatpak, fwupdmgr, paru, pikaur, yay, jq, tmux, dnf ] = output.map(Boolean)
        cfg.packages = { pacman, flatpak, fwupdmgr, paru, pikaur, yay, jq, tmux, dnf }
        if (!cfg.wrapper) cfg.wrapper = paru ? "paru" : yay ? "yay" : pikaur ? "pikaur" : ""

        const terminals = output.slice(9).filter(Boolean).map(item => ({
            "name": item.split("/").pop(),
            "value": item
        }))
        cfg.terminals = terminals.length > 0 ? terminals : null
        if (!cfg.terminal) cfg.terminal = "kde-default"
        else if (cfg.terminal !== "kde-default" && cfg.terminal !== "custom" &&
                 !terminals.some(t => t.value === cfg.terminal)) cfg.terminal = "kde-default"

        if (!pacman) plasmoid.configuration.arch = false
        if (!pacman || (!yay && !paru && !pikaur)) plasmoid.configuration.aur = false
        if (!dnf) plasmoid.configuration.dnf = false
        if (!flatpak) plasmoid.configuration.flatpak = false
        if (!fwupdmgr) plasmoid.configuration.fwupd = false
        if (!tmux) plasmoid.configuration.tmuxSession = false
        if (!jq) {
            plasmoid.configuration.widgets = false
            plasmoid.configuration.feedsEnabled = false
        }
    })
}


function upgradePackage(name, appID, contentID) {
    if (sts.upgrading) return

    if (appID) {
        runInTerminal("upgrade", "flatpak-pkg", appID, name)
    } else if (contentID) {
        runInTerminal("upgrade", "widget-pkg", contentID, name)
    }
}

function management() {
    runInTerminal("management")
}


function upgradingState() {
    const checkProc = `pgrep -f "apdatifier.*upgrade*"`
    execute(checkProc, (cmd, out, err, code) => {
        if (!out) {
            sts.busy = sts.upgrading = false
            upgradeTimer.stop()
            execute(bash('utils', "currentVersions"), (cmd, out, err, code) => {
                if (Error(code, err)) return
                if (!out || !validJSON(out)) return
                const currentVersions = JSON.parse(out)
                const newList = cache.filter(cached => {
                    const current = currentVersions.find(pkg => pkg.NM.replace(/ /g, "-").toLowerCase() === cached.NM)
                    return current && current.VO === cached.VO + cached.AC
                })
                if (JSON.stringify(cache) !== JSON.stringify(newList)) {
                    cache = newList
                    refreshListModel()
                    saveCache(cache)
                }
                setStatusBar()
                resumeScheduler()
            })
        } else {
            scheduler.stop()
            upgradeTimer.start()
            sts.busy = sts.upgrading = true
            sts.statusMsg = i18n("Upgrade in progress") + "..."
            sts.statusIco = cfg.ownIconsUI ? "toolbar_upgrade" : "akonadiconsole"
        }
        updatePlasmoidStatus()
    })
}


function upgradeSystem() {
    if (sts.upgrading && !cfg.tmuxSession) return
    const ignorePkgs = buildIgnoreList()
    runInTerminal("upgrade", "full", `${ignorePkgs}`)
}

function upgradePart(source) {
    if (sts.upgrading && !cfg.tmuxSession) return
    if (source === "pacman" || source === "dnf") {
        runInTerminal("upgrade", source, buildIgnoreList())
    } else {
        runInTerminal("upgrade", source)
    }
}

function stopCheck() {
    sts.errors = []
    sts.busy = false
    sts.proc?.cleanup()
    setStatusBar()
    resumeScheduler()

    if (isOnline) {
        sts.lastCheck = Date.now()
        saveTimestamp()
    }
}


function loadIgnorePkgs() {
    return new Promise(resolve => {
        if (!cfg.packages || !cfg.packages.pacman) {
            resolve([])
            return
        }

        execute("pacman-conf IgnorePkg", (cmd, out, err, code) => {
            if (code || !out) {
                resolve([])
                return
            }

            const tokens = out.trim().split(/\s+/).filter(Boolean)
            const escapeRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

            const patterns = tokens.map(token => {
                let pat = token.split(/[<>=]/)[0].trim()
                if (!pat) return null
                let re = escapeRe(pat)
                re = re.replace(/\\\*/g, ".*").replace(/\\\?/g, ".")
                return new RegExp("^" + re + "$")
            }).filter(Boolean)

            resolve(patterns)
        })
    })
}

function buildIgnoreList() {
    const rules = !cfg.rules ? [] : JSON.parse(cfg.rules)
    if (!Array.isArray(rules)) return ''

    const ignoreItems = rules.filter(rule =>
        rule && rule.ignore === true
    )

    if (ignoreItems.length === 0) return ''

    return ignoreItems.map(rule => rule.value).join(',')
}


function checkUpdates() {
    if (sts.upgrading) return
    if (!isOnline) return

    sts.errors = []
    scheduler.stop()
    sts.busy = true

    let archRepos = [], archAur = [], dnfPkgs = [], flatpak = [], widgets = [], firmwares = []

    const feeds = cfg.feedsEnabled ? parseCustomFeeds(cfg.feeds).map(u => `'${u}'`).join(' ') : ""
    const news = feeds && cfg.packages?.jq

             news ? checkNews() :
         cfg.arch ? checkRepos() :
          cfg.dnf ? checkDnf() :
          cfg.aur ? checkAur() :
      cfg.flatpak ? checkFlatpak() :
      cfg.widgets ? checkWidgets() :
        cfg.fwupd ? checkFirmwares() :
                    merge()

    function checkNews() {
        const next = () => cfg.arch ? checkRepos() : cfg.dnf ? checkDnf() : cfg.aur ? checkAur() : cfg.flatpak ? checkFlatpak() :
                           cfg.widgets ? checkWidgets() : cfg.fwupd ? checkFirmwares() : merge()
        sts.statusIco = cfg.ownIconsUI ? "status_news" : "news-subscribe"
        sts.statusMsg = i18n("Checking latest news...")
        execute(bash('utils', 'rss', feeds), (cmd, out, err, code) => {
            if (handleError(code, err, "news", next)) return
            if (out) {
                const news = JSON.parse(out.trim())
                if (cfg.notifyNews) {
                    const currentLinks = new Set(Array.from(Array(newsModel.count), (_, i) => newsModel.get(i).link))
                    const newItems = news.filter(item => !currentLinks.has(item.link))
                    if (newItems.length > 0) {
                        const title = i18np("%1 new article", "%1 new articles", newItems.length)
                        const body = newItems.map(item => `<b>${item.title}</b>: ${item.article}`).join("\n")
                        notify.send("news", title, body, newItems[0].link)
                    }
                }

                if (newsModel.count === 0) {
                    news.forEach(item => addNewsItem(item))
                } else {
                    let newLinks = news.map(item => item.link)
                    let prevLinks = modelToArray(newsModel).map(item => item.link)

                    news.forEach(item => {
                        if (!prevLinks.includes(item.link)) addNewsItem(item)
                    })

                    for (let i = newsModel.count - 1; i >= 0; --i) {
                        let modelItem = newsModel.get(i)
                        if (!newLinks.includes(modelItem.link)) newsModel.remove(i)
                    }
                }

                saveNews()
            }

            next()
        }, procOpt)
    }

    function checkRepos() {
        const next = () => cfg.dnf ? checkDnf() : cfg.aur ? checkAur() : cfg.flatpak ? checkFlatpak() :
                           cfg.widgets ? checkWidgets() : cfg.fwupd ? checkFirmwares() : merge()
        sts.statusIco = cfg.ownIconsUI ? "status_package" : "apdatifier-package"
        sts.statusMsg = i18n("Synchronizing pacman databases...")
        execute(bash('utils', 'syncdb'), (cmd, out, err, code) => {
            if (handleError(code, err, "repositories", next)) return
            sts.statusIco = cfg.ownIconsUI ? "status_package" : "apdatifier-package"
            sts.statusMsg = i18n("Checking system updates...")
            execute(`pacman -Qu --dbpath "${cfg.dbPath}" 2>&1`, (cmd, out, err, code) => {
                if (handleError(code, err, "repositories", next)) return
                const updates = out ? out.trim().split("\n") : []
                makeArchList(updates, "repositories").then(result => {
                    archRepos = result
                    next()
                })
            }, procOpt)
        }, procOpt)
    }

    function checkAur() {
        const next = () => cfg.flatpak ? checkFlatpak() : cfg.widgets ? checkWidgets() : cfg.fwupd ? checkFirmwares() : merge()
        sts.statusIco = cfg.ownIconsUI ? "status_package" : "apdatifier-package"
        sts.statusMsg = i18n("Checking AUR updates...")
        const cmdArg = cfg.wrapper === "pikaur" ? " -Qua --noconfirm" : " -Qua"
        execute(withProxy(cfg.wrapper + cmdArg), (cmd, out, err, code) => {
            if (handleError(code, err, "aur", next)) return
            const updates = out ? out.trim().split("\n") : []
            makeArchList(updates, "aur").then(result => {
                archAur = result
                next()
            })
        }, procOpt)
    }

    function checkDnf() {
        const next = () => cfg.aur ? checkAur() : cfg.flatpak ? checkFlatpak() :
                           cfg.widgets ? checkWidgets() : cfg.fwupd ? checkFirmwares() : merge()
        sts.statusIco = cfg.ownIconsUI ? "status_package" : "apdatifier-package"
        sts.statusMsg = i18n("Synchronizing dnf metadata...")

        // A failed sync must not abort the check: the queries below can still use the existing cache.
        execute(withProxy("dnf5 -q makecache") + " >/dev/null 2>&1", (cmd, out, err, code) => {
            sts.statusMsg = i18n("Checking dnf updates...")

            const qfUpdates = '%{name}|%{arch}|%{evr}|%{repoid}|%{summary}|%{url}\\n'
            const qfInstalled = '%{name}|%{arch}|%{evr}|%{reason}\\n'
            const rows = out => out.trim() ? out.trim().split("\n").map(l => l.trim().split("|")) : []

            execute(`dnf5 -q repoquery --cacheonly --upgrades --latest-limit=1 --qf "${qfUpdates}"`, (cmd, out, err, code) => {
                if (handleError(code, err, "dnf", next)) return
                const updates = rows(out)
                if (updates.length === 0) { dnfPkgs = []; next(); return }

                execute(`dnf5 -q repoquery --cacheonly --installed --qf "${qfInstalled}"`, (cmd, out, err, code) => {
                    if (handleError(code, err, "dnf", next)) return
                    const installed = new Map(rows(out).map(p => [p[0] + "." + p[1], { VO: p[2], reason: (p[3] || "").toLowerCase() }]))

                    const seen = new Set()
                    dnfPkgs = updates.filter(p => !seen.has(p[0]) && seen.add(p[0])).map(p => {
                        const found = installed.get(p[0] + "." + p[1]) || {}
                        return {
                            NM: p[0],
                            DE: p.slice(4, -1).join("|"),
                            LN: p[p.length - 1],
                            RE: p[3],
                            VO: found.VO || "",
                            VN: p[2],
                            RN: found.reason === "user" ? "explicit" : "dependency",
                            PV: "dnf"
                        }
                    })
                    next()
                }, procOpt)
            }, procOpt)
        }, procOpt)
    }

    function checkFlatpak() {
        const next = () => cfg.widgets ? checkWidgets() : cfg.fwupd ? checkFirmwares() : merge()
        sts.statusIco = cfg.ownIconsUI ? "status_flatpak" : "apdatifier-flatpak"
        sts.statusMsg = i18n("Synchronizing flatpak appstream...")
        execute(withProxy("flatpak update --appstream") + " >/dev/null 2>&1", (cmd, out, err, code) => {
            if (handleError(code, err, "flatpak", next)) return
            sts.statusIco = cfg.ownIconsUI ? "status_flatpak" : "apdatifier-flatpak"
            sts.statusMsg = i18n("Checking flatpak updates...")
            execute(withProxy("flatpak remote-ls --app --updates --show-details"), (cmd, out, err, code) => {
                if (handleError(code, err, "flatpak", next)) return
                const updates = out.trim()
                makeFlatpakList(updates, "flatpak").then(result => {
                    flatpak = result
                    next()
                })
            }, procOpt)
        }, procOpt)
    }

    function checkWidgets() {
        const next = () => cfg.fwupd ? checkFirmwares() : merge()
        sts.statusIco = cfg.ownIconsUI ? "status_widgets" : "start-here-kde-plasma-symbolic"
        sts.statusMsg = i18n("Checking widgets updates...")
        execute(bash('widgets', 'check'), (cmd, out, err, code) => {
            if (handleError(code, err, "widgets", next)) return
            widgets = JSON.parse(out.trim())
            next()
        }, procOpt)
    }

    function checkFirmwares() {
        sts.statusIco = cfg.ownIconsUI ? "status_package" : "apdatifier-package"
        sts.statusMsg = i18n("Checking firmware updates...")
        execute(withProxy("fwupdmgr refresh --force"), (cmd, out, err, code) => {
            if (handleError(code, err, "fwupdmgr", merge)) return
            execute("fwupdmgr get-updates --json", (cmd, out, err, code) => {
                if (handleError(code, err, "fwupdmgr", merge)) return
                firmwares = JSON.parse(out).Devices.map(device => ({
                    NM: `${device.Vendor}-${device.Name}`.replace(/ /g, "-").toLowerCase(),
                    RE: "fwupd",
                    DE: device.Releases?.[0]?.Summary || "",
                    LN: device.Releases?.[0]?.Homepage || "",
                    IN: device.Icons?.[0] || "",
                    VO: device.Version || "",
                    VN: device.Releases?.[0]?.Version || ""
                }))

                merge()
            }, procOpt)
        }, procOpt)
    }

    function merge() {
        const list = keys(archRepos.concat(archAur, dnfPkgs, flatpak, widgets, firmwares))

        const finish = (finalList) => {
            sts.errors.length > 0
                ? runLater(3000, () => isOnline ? finalize(finalList) : stopCheck())
                : finalize(finalList)
        }

        loadIgnorePkgs().then(ignorePatterns => {
            if (!ignorePatterns || ignorePatterns.length === 0) {
                finish(list)
            } else {
                const filtered = list.filter(pkg => !ignorePatterns.some(re => re.test(pkg.NM)))
                finish(filtered)
            }
        })
    }
}

function makeArchList(updates, source) {
    return new Promise((resolve) => {
        if (updates.length === 0) {
            resolve([])
        } else {
            const updateRe = /^([A-Za-z0-9@._+-]+)\s+(\S+)\s+->\s+(\S+)/
            const parsed = updates.map(l => l.trim()).map(l => l.match(updateRe)).filter(Boolean)
            if (parsed.length === 0) {
                resolve([])
                return
            }

            const pkgs = parsed.map(m => m[1]).join(' ')
            execute(`LC_ALL=C.UTF-8 pacman -Sl --dbpath "${cfg.dbPath}" | awk 'index($0,"[installed:")>0'`, (cmd, out, err, code) => {
                if (code && handleError(code, err, source, () => resolve([]))) return
                const repositories = out.trim().split('\n')

                execute("LC_ALL=C.UTF-8 pacman -Qi " + pkgs, (cmd, out, err, code) => {
                    if (code && handleError(code, err, source, () => resolve([]))) return
                    const descriptions = out.trim().split('\n\n')

                    execute(bash('utils', 'getIcons', pkgs), (cmd, out, err, code) => {
                        if (code && handleError(code, err, source, () => resolve([]))) return
                        const icons = out.split('\n')

                        const iconsMap = new Map()
                        icons.map(l => l.split(' ', 2))
                             .filter(([name, icon]) => name && icon)
                             .forEach(([name, icon]) => iconsMap.set(name, icon))

                        const versionsMap = new Map()
                        parsed.forEach(m => versionsMap.set(m[1], { currentVer: m[2], newVer: m[3] }))

                        const repositoriesMap = new Map()
                        repositories.forEach(line => {
                            const [repo, name] = line.trim().split(/\s+/)
                            if (!repositoriesMap.has(name)) {
                                repositoriesMap.set(name, repo)
                            }
                        })

                        const keyMap = {
                            'Name':           'NM',
                            'Description':    'DE',
                            'URL':            'LN',
                            'Groups':         'GR',
                            'Provides':       'PR',
                            'Depends On':     'DP',
                            'Required By':    'RQ',
                            'Optional For':   'OF',
                            'Conflicts With': 'CF',
                            'Replaces':       'RP',
                            'Installed Size': 'IS',
                            'Install Date':   'DT',
                            'Install Reason': 'RN'
                        }

                        const packagesData = descriptions.map(description => {
                            const pkg = {}
                            const lines = description.split('\n')
                            for (const line of lines) {
                                const match = line.match(/^(\w+(?:\s+\w+)*)\s+:\s*(.*)/)
                                if (match) {
                                    const key = match[1].trim()
                                    const value = match[2].trim()
                                    if (value === "None") continue
                                    const mappedKey = keyMap[key]
                                    if (mappedKey) pkg[mappedKey] = value
                                }
                            }

                            if (iconsMap.has(pkg.NM)) pkg.IN = iconsMap.get(pkg.NM)

                            const versions = versionsMap.get(pkg.NM) || {}
                            pkg.VO = versions.currentVer || ""
                            pkg.VN = (versions.newVer === "latest-commit") ? i18n("latest commit") : (versions.newVer || "")
                            pkg.RE = repositoriesMap.get(pkg.NM) || (pkg.NM.endsWith("-git") || pkg.VN === i18n("latest commit") ? "devel" : "aur")

                            if (pkg.RN.includes("Explicitly")) {
                                pkg.RN = "explicit"
                            } else if (!pkg.RQ && !pkg.OF) {
                                pkg.RN = "orphan"
                            } else {
                                pkg.RN = "dependency"
                            }

                            delete pkg.OF

                            return pkg
                        })

                        resolve([...new Map(packagesData.map(item => [item.NM, item])).values()])
                    }, procOpt)
                }, procOpt)
            }, procOpt)
        }
    })
}


function makeFlatpakList(updates) {
    return new Promise((resolve) => {
        if (!updates) {
            resolve([])
        } else {
            execute("flatpak list --app --columns=application,version,active", (cmd, out, err, code) => {
                if (code && handleError(code, err, "flatpak", () => resolve([]))) return
                const description = out.trim().split("\n").reduce((obj, line) => {
                    const [ID, VO, AC] = line.split("\t").map(entry => entry.trim())
                    obj[ID] = { VO, AC }
                    return obj
                }, {})
                const extendedList = updates.split("\n").map(line => {
                    const [NM, DE, ID, VN, BR, , RE, , CM, RT, IS, DS] = line.split("\t").map(entry => entry.trim())
                    const { VO, AC } = description[ID]
                    return {
                        NM: NM.replace(/ /g, "-").toLowerCase(),
                        DE, LN: (RE === "flathub" || RE === "flatpark") ? `https://${RE}.org/apps/${ID}` : "",
                        ID, BR, RE, AC, CM, RT, IS, DS, VO,
                        VN: VO === VN ? i18n("latest commit") : VN
                    }
                })
                resolve(extendedList)
            }, procOpt)
        }
    })
}


function sortList(list, byName) {
    if (!list) return

    return list.sort((a, b) => {
        const name = a.NM.localeCompare(b.NM)
        const repo = a.RE.localeCompare(b.RE)
        if (byName || !cfg.sorting) return name

        if (a.IM !== b.IM) return a.IM ? -1 : 1

        const develA = a.RE.includes("devel")
        const develB = b.RE.includes("devel")
        if (develA !== develB) return develA ? -1 : 1

        const aurA = a.RE.includes("aur")
        const aurB = b.RE.includes("aur")
        if (aurA !== aurB) return aurA ? -1 : 1

        return repo || name
    })
}


function refreshListModel(list) {
    list = sortList(applyRules(list || cache)) || []
    sts.count = list.length || 0
    setStatusBar()

    if (!list) return

    listModel.clear()
    list.forEach(item => listModel.append(item))
}


function finalize(list) {
    sts.busy = false
    resumeScheduler()

    sts.lastCheck = Date.now()
    saveTimestamp()

    if (cfg.notifyErrors && sts.error) {
        const notifyMsg = sts.errors.map(err => `<b>${err.type}</b> => ${err.message} (Exit code ${err.code})`).join('\n\n')
        notify.send("error", i18np("%1 error occurred", "%1 errors occurred", sts.errors.length), notifyMsg)
    }

    if (!list) {
        listModel.clear()
        execute(writeFile("[]", '>', cacheFile))
        cache = []
        sts.count = 0
        setStatusBar()
        return
    }

    if (sts.error && cache.length > 0) {
        var errorTypes = {}
        for (var i = 0; i < sts.errors.length; i++) errorTypes[sts.errors[i].type] = true

        var currentNames = {}
        for (var j = 0; j < list.length; j++) currentNames[list[j].NM] = true
        
        var cachedPackages = []
        for (var k = 0; k < cache.length; k++) {
            var cached = cache[k]
            if (currentNames[cached.NM]) continue
            
            if (cached.PV === "dnf") {
                if (errorTypes.dnf) cachedPackages.push(cached)
            } else if (errorTypes.repositories && cached.RE && cached.RE !== "aur" && cached.RE !== "devel") {
                cachedPackages.push(cached)
            } else if (errorTypes.aur && (cached.RE === "aur" || cached.RE === "devel")) {
                cachedPackages.push(cached)
            } else if (errorTypes.flatpak && cached.ID) { 
                cachedPackages.push(cached)
            } else if (errorTypes.widgets && cached.CN) {
                cachedPackages.push(cached)
            }
        }

        list = list.concat(cachedPackages)
    }

    refreshListModel(list)

    if (cfg.notifyUpdates) {
        const cached = new Map(cache.map(el => [el.NM, el.VN]))
        const newList = applyRules(list).filter(el =>
            (!cfg.notifyExplicitOnly || !el.RN || el.RN === "explicit") &&
            (!cached.has(el.NM) || (cfg.notifyEveryBump && cached.get(el.NM) !== el.VN))
        )
    
        if (newList.length > 0) {
            const title = i18np("+%1 new update", "+%1 new updates", newList.length)
            const body = newList.map(pkg => `${pkg.NM} → ${pkg.VN}`).join("\n")
            notify.send("updates", title, body)
        }
    }

    cache = list
    saveCache(cache)
}

function saveCache(list) {
    if (JSON.stringify(list).length > 130000) {
        let start = 0
        const chunkSize = 200
        const json = JSON.stringify(keys(sortList(JSON.parse(JSON.stringify(list)), true))).replace(/},/g, "},\n")
        const lines = json.split("\n")
        while (start < lines.length) {
            const chunk = lines.slice(start, start + chunkSize).join("\n")
            const redir = start === 0 ? ">" : ">>"
            execute(writeFile(chunk, redir, `${cacheFile}_${Math.ceil(start / chunkSize)}`))
            start += chunkSize
        }
        execute(bash('utils', 'combineFiles', cacheFile))
    } else {
        const json = toFileFormat(keys(sortList(JSON.parse(JSON.stringify(list)), true)))
        execute(writeFile(json, '>', cacheFile))
    }
}


function setStatusBar() {
    if (sts.count > 0) {
        sts.statusIco = cfg.ownIconsUI ? "status_pending" : "accept_time_event"
        sts.statusMsg = sts.count + " " + i18np("update is pending", "updates are pending", sts.count)
    } else {
        sts.statusIco = cfg.ownIconsUI ? "status_blank" : ""
        sts.statusMsg = ""
    }
}

function resumeScheduler() {
    if (cfg.checkMode !== "manual") {
        scheduler.start()
    }
}

function searchScheduler(options) {
    if (!isOnline) return
    if (isMetered) return

    const mode = cfg.checkMode
    if (mode === "manual") {
        scheduler.stop()
        return
    }

    const currTime = new Date().getTime()
    const lastCheck = sts.lastCheck || 0
    let nextCheck = null

    if (mode === "interval") {
        const interval = parseFloat(cfg.intervalMinutes)
        const intervalMs = interval * 60 * 1000
        nextCheck = lastCheck ? (lastCheck + intervalMs) : (sts.startTime + intervalMs)
    } else if (mode === "daily") {
        const scheduled = new Date(currTime)
        scheduled.setHours(cfg.dailyHour, cfg.dailyMinute, 0, 0)
        if (scheduled.getTime() <= currTime) scheduled.setDate(scheduled.getDate() + 1)
        nextCheck = scheduled.getTime()
    } else if (mode === "weekly") {
        const scheduled = new Date(currTime)
        const targetDay = Number(cfg.weeklyDay)
        const daysAhead = (targetDay - scheduled.getDay() + 7) % 7
        scheduled.setDate(scheduled.getDate() + daysAhead)
        scheduled.setHours(cfg.weeklyHour, cfg.weeklyMinute, 0, 0)
        if (scheduled.getTime() <= currTime) scheduled.setDate(scheduled.getDate() + 7)
        nextCheck = scheduled.getTime()
    }

    options = options || {}
    if (options.simulate) return nextCheck

    if (mode === "interval") {
        if (nextCheck <= (currTime + 10000) && nextCheck > lastCheck) checkUpdates()
        return
    }

    const scheduled = sts.scheduledCheck
    sts.scheduledCheck = nextCheck
    if (scheduled && scheduled <= currTime) checkUpdates()

    return
}


function getCheckTime() {
    const currTime = new Date().getTime()
    const lastCheck = sts.lastCheck || currTime

    const formatDelta = (ms1, ms2) => {
        const diff = Math.max(0, Math.floor((ms1 - ms2) / 1000))
        const days = Math.floor(diff / 86400)
        const hours = Math.floor((diff % 86400) / 3600)
        const minutes = Math.floor((diff % 3600) / 60)
        const seconds = diff % 60
        const parts = []
        if (days > 0) parts.push([days, i18np("%1 day", "%1 days", days)])
        if (hours > 0) parts.push([hours, i18np("%1 hour", "%1 hours", hours)])
        if (minutes > 0) parts.push([minutes, i18np("%1 minute", "%1 minutes", minutes)])
        if (parts.length === 0 && seconds > 0) return i18n("less than a minute")
        if (seconds > 0) parts.push([seconds, i18np("%1 second", "%1 seconds", seconds)])
        const take = parts.slice(0, 2).map(p => p[1])
        return take.join(' ')
    }

    const lastCheckStr = (currTime > lastCheck) ? `${i18n("Last check:")} ${formatDelta(currTime, lastCheck)} ${i18n("ago")}` : ""

    if (!scheduler.running) return lastCheckStr

    const nextCheck = searchScheduler({ simulate: true })
    if (!nextCheck) return lastCheckStr

    const nextCheckStr = (currTime < nextCheck) ? `${i18n("Next check in:")} ${formatDelta(nextCheck, currTime)}` : ""

    if (lastCheckStr && nextCheckStr) return `${lastCheckStr}\n${nextCheckStr}`
    if (lastCheckStr && !nextCheckStr) return lastCheckStr
    if (!lastCheckStr && nextCheckStr) return nextCheckStr
}


function setIndex(value, arr) {
    let index = 0
    for (let i = 0; i < arr.length; i++) {
        if (arr[i]["value"] == value) {
            index = i
            break
        }
    }
    return index
}

const defaultIcon = "apdatifier-plasmoid"
function setIcon(icon) {
    return icon === "" ? defaultIcon : icon
}


function applyRules(list) {
    const rules = !cfg.rules ? [] : JSON.parse(cfg.rules)

    list.forEach(el => {
        el.IC = el.IN ? el.IN : el.ID ? el.ID : "apdatifier-package"
        el.EX = false
        el.IM = false
    })

    function applyRule(el, rule) {
        const types = {
            'name'  : () => el.NM === rule.value,
            'regex' : () => { try { return new RegExp(rule.value).test(el.NM) } catch(e) { return false } }
        }

        if (types[rule.type] && types[rule.type]()) {
            el.IC = rule.icon
            el.EX = rule.excluded
            el.IM = rule.important
        }
    }

    rules.forEach(rule => list.forEach(el => applyRule(el, rule)))
    return list.filter(el => !el.EX)
}


function keys(list) {
    const keysList = ["GR", "PR", "DP", "RQ", "CF", "RP", "IS", "DT", "RN", "ID", "BR", "AC", "CM", "RT", "DS", "CN", "AU"]

    list.forEach(el => {
        keysList.forEach(key => {
            if (!el.hasOwnProperty(key)) el[key] = ""
            else if (el[key] === "") delete el[key]
        })

        if (el.hasOwnProperty("IC")) delete el["IC"]
        if (el.hasOwnProperty("EX")) delete el["EX"]
        if (el.hasOwnProperty("IM")) delete el["IM"]
    })

    return list
}


function switchScheduler() {
    if (cfg.checkMode === "manual" || sts.busy) return
    scheduler.running ? scheduler.stop() : scheduler.start()
}

function toFileFormat(obj) {
    return JSON.stringify(obj, null, 2)
}

function validJSON(string, file) {
    try {
        const json = JSON.parse(string)
        if (json && typeof json === "object") return json
    }
    catch (e) {
        file ? Error(1, `JSON data at ${file} is corrupted or broken and cannot be processed`)
             : Error(1, "JSON data is broken and cannot be processed")
    }

    return false
}

function isValidFeedUrl(value) {
  return /^https?:\/\/\S+$/i.test((value || "").trim())
}

function isValidProxyUrl(value) {
  const v = (value || "").trim()
  return v === "" || /^(https?|socks4a?|socks5h?):\/\/\S+$/i.test(v)
}

function parseCustomFeeds(value) {
  return String(value || "")
    .split(/[\n|]/)
    .map(feed => feed.trim())
    .filter(isValidFeedUrl)
}

function serializeCustomFeeds(value) {
  return (Array.isArray(value) ? value : parseCustomFeeds(value))
    .map(feed => feed.trim())
    .filter((feed, index, feeds) => isValidFeedUrl(feed) && feeds.indexOf(feed) === index)
    .join("|")
}



function modelToArray(model) {
    const array = new Array(model.count)
    for (let i = 0; i < model.count; i++) {
        array[i] = model.get(i)
    }
    return array
}

function findInsertIndex(news) {
    const n = newsModel.count
    let firstRemoved = n

    for (let i = 0; i < n; i++) {
        if (newsModel.get(i).removed) {
            firstRemoved = i
            break
        }
    }

    const start = news.removed ? firstRemoved : 0
    const end = news.removed ? n : firstRemoved

    for (let i = start; i < end; i++) {
        if (newsModel.get(i).timestamp < news.timestamp)
            return i
    }

    return end
}

function saveNews() {
    execute(writeFile(toFileFormat(modelToArray(newsModel)), '>', newsFile))
}

function addNewsItem(news) {
    newsModel.insert(findInsertIndex(news), news)
}

function removeNewsItem(index) {
    const item = newsModel.get(index)
    if (!item || item.removed) return

    let to = findInsertIndex({ timestamp: item.timestamp, removed: true })
    if (to > index) to--

    newsModel.move(index, to, 1)
    newsModel.setProperty(to, "removed", true)

    saveNews()
}
